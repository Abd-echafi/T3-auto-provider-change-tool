import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activateCodexReset } from '@/windows/codex-activation';
import { WINDOW_MS, WINDOW_SAMPLE_INTERVAL_MS } from '@/windows/provider';
import { Scheduler } from '@/windows/scheduler';
import { StateStore } from '@/windows/store';
import { codexAccountKey, T3WindowSource, type T3Provider } from '@/windows/t3-provider';

let directory: string;
let binary: string;
let state: StateStore;
let clock: number;
let outcomeLog: string[];
const resetAt = 1_800_000_000_000;
const accountKey = codexAccountKey('account@example.test', 'workspace')!;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 't3-reset-test-'));
  binary = join(directory, 'codex');
  const fixture = fileURLToPath(new URL('fake-codex.ts', import.meta.url));
  writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o700 });
  state = new StateStore(join(directory, 'state.sqlite'));
  clock = resetAt - 60_000;
  outcomeLog = [];
});

afterEach(() => {
  state.close();
  rmSync(directory, { recursive: true, force: true });
});

function mode(value: string) {
  writeFileSync(join(directory, 'fixture.json'), JSON.stringify({ mode: value, now: clock }));
}

function sent(): unknown[] {
  try {
    return readFileSync(join(directory, 'sent.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function probe(account: string, reset: number, claim: () => boolean) {
  let probeClock = clock;
  return activateCodexReset({ binary, home: directory }, directory, account, reset, claim,
    () => probeClock, async delay => { probeClock += delay; });
}

const snapshots = { resetsAt: resetAt, usedPercent: 9 };
function harness() {
  const snapshot = { ...snapshots, weekly: 5, checkedAt: () => clock };
  const read = (): T3Provider[] => ['first', 'alias'].map(instanceId => ({
    instanceId, enabled: true, driver: 'codex', installed: true, status: 'ready',
    auth: { status: 'authenticated', type: 'chatgpt', email: 'account@example.test', workspaceId: 'workspace' },
    usageLimits: {
      checkedAt: new Date(snapshot.checkedAt()).toISOString(),
      windows: [
        { windowDurationMins: 300, usedPercent: snapshot.usedPercent, resetsAt: new Date(snapshot.resetsAt).toISOString() },
        { windowDurationMins: 10080, usedPercent: snapshot.weekly },
      ],
    },
  }));
  const client = {
    connected: true,
    connect: async () => {},
    close: async () => {},
    runtimeUnchanged: async () => true,
    refreshProviders: async () => {},
    getConfig: async () => ({ providers: read() }),
  };
  const source = new T3WindowSource(() => client, 60_000, () => clock, (_id, account, reset, claim) =>
    probe(account, reset, claim));
  const scheduler = () => new Scheduler(['first', 'alias'].map(id => source.provider(id)), state,
    (id, outcome) => outcomeLog.push(`${id}:${outcome}`), () => clock);
  return { snapshot, scheduler };
}

test('uses a fresh observed reset, sends Hello through App Server once across aliases, and verifies the next countdown', async () => {
  const { snapshot, scheduler } = harness();
  const initial = scheduler();
  await initial.check();
  expect(sent()).toEqual([]);
  await initial.stop();
  state.close();
  state = new StateStore(join(directory, 'state.sqlite'));

  clock = resetAt + 1000;
  snapshot.usedPercent = 0;
  snapshot.resetsAt = clock + WINDOW_MS;
  mode('rolling');
  const resumed = scheduler();
  await Promise.all([resumed.check(), resumed.check('first'), resumed.check('alias')]);
  expect(sent()).toEqual([[{ type: 'text', text: 'Hello', text_elements: [] }]]);
  expect(outcomeLog.some(entry => entry.endsWith(':countdown-verified'))).toBe(false);

  await resumed.check();
  expect(sent()).toHaveLength(1);
  clock += WINDOW_SAMPLE_INTERVAL_MS;
  snapshot.resetsAt = clock + WINDOW_MS;
  await resumed.check();
  expect(outcomeLog.some(entry => entry.endsWith(':countdown-verified'))).toBe(false);

  // A greeting can start a fixed countdown before usage rounds above zero.
  clock += WINDOW_SAMPLE_INTERVAL_MS;
  snapshot.resetsAt = resetAt + 1000 + WINDOW_MS;
  await resumed.check();
  expect(outcomeLog.some(entry => entry.endsWith(':countdown-verified'))).toBe(false);
  clock += WINDOW_SAMPLE_INTERVAL_MS;
  await resumed.check();
  expect(outcomeLog.filter(entry => entry.endsWith(':countdown-verified'))).toHaveLength(1);
  await resumed.check();
  expect(outcomeLog.at(-1)).toEndWith(':active');
  expect(sent()).toHaveLength(1);
  await resumed.stop();
});

test('skips unknown reset history, stale snapshots, and exhausted T3 weekly quota', async () => {
  const { snapshot, scheduler } = harness();
  const instance = scheduler();
  clock = resetAt + 1000;
  snapshot.usedPercent = 0;
  mode('normal');
  await instance.check();
  expect(sent()).toEqual([]);

  clock = resetAt - 1000;
  snapshot.usedPercent = 2;
  await instance.check();
  clock = resetAt + 1000;
  snapshot.usedPercent = 0;
  snapshot.checkedAt = () => resetAt - 80_000;
  await instance.check();
  expect(sent()).toEqual([]);

  clock += 60_000;
  snapshot.checkedAt = () => clock;
  snapshot.weekly = 100;
  await instance.check();
  expect(sent()).toEqual([]);
  await instance.stop();
});

test('direct preflight skips newer countdowns, ineligible quotas, and mismatched accounts before claiming', async () => {
  clock = resetAt + 1000;
  const claim = mock(() => true);
  const activate = () => probe(accountKey, resetAt, claim);
  for (const [scenario, expected] of [
    ['started-elsewhere', 'countdown-already-active'],
    ['weekly-exhausted', 'quota-blocked'],
    ['no-included-quota', 'quota-blocked'],
  ] as const) {
    mode(scenario);
    expect(await activate()).toBe(expected);
  }
  mode('wrong-account');
  await expect(activate()).rejects.toMatchObject({ kind: 'authentication' });
  expect(claim).not.toHaveBeenCalled();
  expect(sent()).toEqual([]);
});

test('never resends across a restart after losing the App Server response', async () => {
  const { snapshot, scheduler } = harness();
  const initial = scheduler();
  await initial.check();
  clock = resetAt + 1000;
  snapshot.usedPercent = 0;
  mode('connection-lost');
  await initial.check();
  expect(sent()).toHaveLength(1);
  expect(outcomeLog.some(entry => entry.endsWith(':submission-unconfirmed'))).toBe(true);
  await initial.stop();
  state.close();
  state = new StateStore(join(directory, 'state.sqlite'));

  clock += 60_000;
  mode('normal');
  const resumed = scheduler();
  await resumed.check();
  expect(sent()).toHaveLength(1);
  snapshot.resetsAt = clock + WINDOW_MS - 60_000;
  snapshot.usedPercent = 1;
  await resumed.check();
  expect(outcomeLog.some(entry => entry.endsWith(':countdown-verified'))).toBe(true);
  await resumed.stop();
});
