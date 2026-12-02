import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ProviderFailure, WINDOW_MINUTES, WINDOW_MS, WINDOW_SAMPLE_INTERVAL_MS, showsFullWindow, type ResetActivationResult } from './provider';
import { codexAccountKey, WEEKLY_WINDOW_MINUTES } from './t3-provider';

type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

type Profile = { binary: string; home: string };

export async function codexProfile(t3Home: string, providerId: string, binary: string): Promise<Profile> {
  const settings = record(await Bun.file(join(t3Home, 'userdata/settings.json')).json());
  const provider = record(record(settings?.providerInstances)?.[providerId]);
  if (provider?.driver !== 'codex' || provider.enabled === false) throw new ProviderFailure('unavailable');

  const config = record(provider.config);
  const shadowHome = typeof config?.shadowHomePath === 'string' ? config.shadowHomePath.trim() : '';
  const sharedHome = typeof config?.homePath === 'string' ? config.homePath.trim() : '';
  const configuredHome = shadowHome || sharedHome || join(homedir(), '.codex');
  const home = configuredHome.startsWith('~/') ? join(homedir(), configuredHome.slice(2)) : configuredHome;
  if (!isAbsolute(home)) throw new ProviderFailure('unavailable');
  return { home, binary };
}

function codexEnvironment(home: string): Record<string, string> {
  const env: Record<string, string> = { CODEX_HOME: home };
  for (const key of ['HOME', 'USER', 'PATH', 'LANG', 'TMPDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY',
    'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function* messages(stream: ReadableStream<Uint8Array>): AsyncGenerator<JsonObject> {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      if (newline > 1_048_576) throw new ProviderFailure('unavailable');
      const message = record(JSON.parse(pending.slice(0, newline)));
      if (message) yield message;
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
    if (pending.length > 1_048_576) throw new ProviderFailure('unavailable');
  }
}

function rpcFailure(error: JsonObject): ProviderFailure {
  const status = record(error.data)?.status;
  const message = typeof error.message === 'string' ? error.message : '';
  if (status === 401 || /\b401\s+Unauthorized\b/i.test(message)) return new ProviderFailure('authentication');
  if (status === 429 || /\b429\s+Too Many Requests\b/i.test(message)) return new ProviderFailure('rate-limit');
  return new ProviderFailure('unavailable');
}

type QuotaCheck =
  | { kind: 'eligible' | 'countdown-already-active' | 'quota-blocked' }
  | { kind: 'full-window'; resetsAt: number };

function checkQuota(usage: JsonObject, checkedAt: number): QuotaCheck {
  const bucket = record(record(usage.rateLimitsByLimitId)?.codex ?? usage.rateLimits);
  if (bucket?.limitId !== 'codex') return { kind: 'quota-blocked' };
  const windows = [record(bucket.primary), record(bucket.secondary)];
  const session = windows.find(window => window?.windowDurationMins === WINDOW_MINUTES);
  const weekly = windows.find(window => window?.windowDurationMins === WEEKLY_WINDOW_MINUTES);
  if (!session || !weekly) return { kind: 'quota-blocked' };

  const reset = session.resetsAt;
  const resetsAt = typeof reset === 'number' && Number.isSafeInteger(reset * 1000) ? reset * 1000 : undefined;
  const hasFutureReset = resetsAt !== undefined && resetsAt > checkedAt;
  if (hasFutureReset && (session.usedPercent !== 0 || !showsFullWindow(resetsAt, checkedAt))) {
    return { kind: 'countdown-already-active' };
  }
  if ((reset !== null && resetsAt === undefined) || usage.ordinaryUsageAllowed !== true ||
      bucket.rateLimitReachedType != null || bucket.spendControlReached === true || session.usedPercent !== 0 ||
      typeof weekly.usedPercent !== 'number' || !Number.isFinite(weekly.usedPercent) ||
      weekly.usedPercent < 0 || weekly.usedPercent >= 100) {
    return { kind: 'quota-blocked' };
  }
  return hasFutureReset ? { kind: 'full-window', resetsAt } : { kind: 'eligible' };
}

export async function activateCodexReset(
  profile: Profile,
  cwd: string,
  accountKey: string,
  resetAt: number,
  claim: () => boolean,
  now = Date.now,
  wait = (ms: number) => Bun.sleep(ms),
): Promise<ResetActivationResult> {
  const child = Bun.spawn([
    profile.binary, 'app-server', '--listen', 'stdio://',
    '-c', 'model_provider="openai"', '-c', 'web_search="disabled"',
    '--disable', 'hooks', '--disable', 'plugins',
  ], { cwd, env: codexEnvironment(profile.home), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const incoming = messages(child.stdout);
  let requestId = 0;

  function send(message: JsonObject) {
    child.stdin.write(JSON.stringify(message) + '\n');
    child.stdin.flush();
  }

  async function request(method: string, params: JsonObject): Promise<JsonObject> {
    const id = ++requestId;
    send({ id, method, params });
    for (let next = await incoming.next(); !next.done; next = await incoming.next()) {
      const reply = next.value;
      if (reply.method !== undefined || reply.id !== id) continue;
      const error = record(reply.error);
      if (error) throw rpcFailure(error);
      const result = record(reply.result);
      if (result) return result;
      break;
    }
    throw new ProviderFailure('unavailable');
  }

  try {
    await request('initialize', { clientInfo: { name: 't3_codex_window_activation', version: '1.0.0' } });
    send({ method: 'initialized' });

    const { account: rawAccount } = await request('account/read', { refreshToken: false });
    const account = record(rawAccount);
    if (account?.type !== 'chatgpt') throw new ProviderFailure('authentication');

    const { thread } = await request('thread/start', {
      cwd, ephemeral: true, modelProvider: 'openai', sandbox: 'read-only', approvalPolicy: 'never',
      developerInstructions: 'Reply with a short greeting. Do not call tools or perform any other work.',
    });
    const threadId = record(thread)?.id;
    if (typeof threadId !== 'string') throw new ProviderFailure('unavailable');

    async function readQuota() {
      const usage = await request('account/rateLimits/read', { excludeResetCreditDetails: true });
      if (codexAccountKey(account?.email, usage.accountId) !== accountKey) throw new ProviderFailure('authentication');
      const checkedAt = now();
      return { checkedAt, quota: checkQuota(usage, checkedAt) };
    }

    const first = await readQuota();
    if (first.quota.kind === 'quota-blocked' || first.quota.kind === 'countdown-already-active') return first.quota.kind;
    let checkedAt = first.checkedAt;
    if (first.quota.kind === 'full-window') {
      await wait(WINDOW_SAMPLE_INTERVAL_MS);
      const next = await readQuota();
      if (next.quota.kind === 'quota-blocked') return 'quota-blocked';
      checkedAt = next.checkedAt;
      const elapsed = checkedAt - first.checkedAt;
      if (next.quota.kind !== 'full-window' || next.quota.resetsAt <= first.quota.resetsAt ||
          elapsed < WINDOW_SAMPLE_INTERVAL_MS ||
          Math.abs(next.quota.resetsAt - first.quota.resetsAt - elapsed) > 2000) {
        return 'countdown-already-active';
      }
    }
    if (checkedAt < resetAt || checkedAt - resetAt >= WINDOW_MS) return 'quota-blocked';
    if (!claim()) return 'already-attempted';

    const { turn } = await request('turn/start', {
      threadId, serviceTierForTurn: 'default', input: [{ type: 'text', text: 'Hello', text_elements: [] }],
    });
    const turnId = record(turn)?.id;
    for (let next = await incoming.next(); !next.done; next = await incoming.next()) {
      if (next.value.method !== 'turn/completed') continue;
      const params = record(next.value.params);
      const completed = record(params?.turn);
      if (params?.threadId === threadId && typeof turnId === 'string' && completed?.id === turnId) {
        if (completed.status === 'completed') return 'submitted';
        break;
      }
    }
    throw new ProviderFailure('unavailable');
  } finally {
    clearTimeout(timeout);
    child.kill('SIGKILL');
    await incoming.return(undefined);
    await child.exited;
  }
}
