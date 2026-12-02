import { expect, mock, test } from 'bun:test';
import { readCodexWindow, T3WindowSource, type T3Provider } from '@/windows/t3-provider';
import { validateConfig } from '@/policy.ts';

const now = 1_800_000_000_000;
const maxAge = 600_000;
const checkedAt = new Date(now - 100).toISOString();
const resetsAt = new Date(now + 60_000).toISOString();
const active = { windowDurationMins: 300, usedPercent: 1, resetsAt };

function codex(instanceId = 'codex'): T3Provider {
  return {
    instanceId, driver: 'codex', enabled: true, installed: true, status: 'ready',
    auth: { status: 'authenticated' },
    usageLimits: { checkedAt, windows: [active, { windowDurationMins: 10_080, usedPercent: 9, resetsAt }] },
  };
}

const read = (provider: T3Provider | undefined) => readCodexWindow(provider, now, maxAge);

test('reads a live five-hour countdown from the T3 provider usage snapshot', () => {
  expect(read(codex())).toEqual({ kind: 'active', resetsAt: now + 60_000 });
  const provider = codex();
  provider.usageLimits!.windows = [{ ...active, windowDurationMins: 10_080 }];
  expect(read(provider)).toEqual({ kind: 'unknown', reason: 'five-hour-window-unavailable' });
});

test('treats zero usage, missing resets, and elapsed reset times as ambiguous', () => {
  for (const window of [
    { ...active, usedPercent: 0 },
    { ...active, resetsAt: null },
    { ...active, resetsAt: checkedAt },
    { usedPercent: 1, resetsAt },
  ]) {
    const provider = codex();
    provider.usageLimits!.windows = [window];
    expect(read(provider).kind).toBe('unknown');
  }
});

test('honors T3 disablement and distinguishes unavailable readings from expired authentication', () => {
  const provider = codex();
  expect(read(undefined)).toEqual({ kind: 'unknown', reason: 'provider-unavailable' });
  expect(read({ ...provider, driver: 'antigravity' })).toEqual({ kind: 'unknown', reason: 'provider-unavailable' });
  expect(read({ ...provider, enabled: false })).toEqual({ kind: 'unknown', reason: 'provider-disabled' });
  expect(() => read({ ...provider, auth: { status: 'unauthenticated' } })).toThrow('authentication');
  provider.usageLimits!.checkedAt = new Date(now - maxAge - 1).toISOString();
  expect(() => read(provider)).toThrow('unavailable');
  provider.usageLimits = undefined;
  expect(() => read(provider)).toThrow('unavailable');
});

test('coalesces catalog refreshes for multiple accounts and reconnects after T3 restarts', async () => {
  let providers = [codex('first'), { ...codex('second'), enabled: false }];
  let runtimeUnchanged = true;
  const makeClient = () => ({
    get connected() { return true; },
    connect: mock(async () => {}),
    close: mock(async () => {}),
    refreshProviders: mock(async () => {}),
    getConfig: mock(async () => ({ providers })),
    runtimeUnchanged: mock(async () => runtimeUnchanged),
  });
  const initial = makeClient();
  const restarted = makeClient();
  const create = mock(() => initial).mockReturnValueOnce(initial).mockReturnValueOnce(restarted);
  const source = new T3WindowSource(create, maxAge, () => now);
  const first = source.provider('first');
  const second = source.provider('second');
  const results = await Promise.all([first.readWindow(), second.readWindow()]);
  expect(results.map(result => result.kind)).toEqual(['active', 'unknown']);
  expect(initial.refreshProviders).toHaveBeenCalledTimes(1);

  runtimeUnchanged = false;
  providers = [codex('second')];
  expect(await second.readWindow()).toEqual({ kind: 'active', resetsAt: now + 60_000 });
  expect(initial.close).toHaveBeenCalledTimes(1);
  expect(restarted.connect).toHaveBeenCalledTimes(1);
  expect(restarted.refreshProviders).toHaveBeenCalledTimes(1);
  await source.close();
  expect(restarted.close).toHaveBeenCalledTimes(1);
});

test('keeps window monitoring opt-in and validates the provider list and webhook settings', () => {
  expect(validateConfig({}).codexWindows).toBeNull();
  const config = { providerIds: ['codex', 'codex_two'], webhookPort: 3030, webhookTokenFile: '/private/token' };
  expect(validateConfig({ codexWindows: config }).codexWindows).toEqual(config);
  expect(() => validateConfig({ codexWindows: { ...config, providerIds: ['codex', 'codex'] } })).toThrow('providerIds');
  expect(() => validateConfig({ codexWindows: { ...config, webhookTokenFile: 'relative' } })).toThrow('absolute');
  expect(() => validateConfig({ codexWindows: { ...config, webhookPort: 0 } })).toThrow('webhookPort');
});
