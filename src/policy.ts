import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { ContinuationCommand, Failure, ModelSelection, ProviderSnapshot, RunSnapshot, ThreadProjection,
  ThreadSnapshot, UsageWindow } from './protocol.ts';

export const SUPPORTED_DRIVERS = ['codex', 'antigravity'];

export type WindowConfig = {
  providerIds: string[];
  webhookPort: number;
  webhookTokenFile: string;
  activateOnReset?: boolean;
  codexBinary?: string;
};

export type Config = {
  accountOrder: string[];
  antigravityAccountOrder: string[];
  projectIds: string[];
  threadIds: string[];
  pollSeconds: number;
  refreshSeconds: number;
  usageMaxAgeSeconds: number;
  failureMaxAgeHours: number;
  maxSwitchesPerHour: number;
  unknownResetCooldownSeconds: number;
  writerReleaseWaitSeconds: number;
  codexWindows: WindowConfig | null;
  t3Home?: string;
  t3Command?: string;
  pythonCommand?: string;
};

export type Attempt = {
  threadId: string;
  runId: string;
  sourceId: string;
  targetId: string;
  at: number;
  status: 'pending' | 'accepted' | 'resumed' | 'writer-conflict' | 'continuation-failed' |
    'release-rejected' | 'superseded' | 'rejected';
  command: ContinuationCommand;
  sourceSelection?: ModelSelection;
  sourceRuntimeMode?: string;
  continuationRunId?: string;
  dispatchAttemptedAt?: number;
  writerRelease?: { at: number; status: 'pending' | 'requested'; outcome?: string };
};

export type State = {
  version: 1;
  startedAt: string;
  cooldowns: Record<string, { runId: string; observedAt: number; until: number }>;
  observedFailures: Record<string, number>;
  attempts: Record<string, Attempt>;
};

export const DEFAULTS: Config = {
  accountOrder: [], antigravityAccountOrder: [], projectIds: [], threadIds: [],
  pollSeconds: 2, refreshSeconds: 300, usageMaxAgeSeconds: 600,
  failureMaxAgeHours: 336, maxSwitchesPerHour: 4,
  unknownResetCooldownSeconds: 300,
  writerReleaseWaitSeconds: 300,
  codexWindows: null,
};

export function newState(now = Date.now()): State {
  return { version: 1, startedAt: new Date(now).toISOString(), cooldowns: {}, observedFailures: {}, attempts: {} };
}

export function validateConfig(input: Record<string, unknown>): Config {
  const config: Record<string, unknown> = { ...DEFAULTS, ...input };
  for (const key of Object.keys(input)) {
    if (!(key in DEFAULTS) && !['t3Home', 't3Command', 'pythonCommand'].includes(key)) throw new Error(`Unknown config field: ${key}`);
  }
  for (const key of ['accountOrder', 'antigravityAccountOrder', 'projectIds', 'threadIds']) {
    const ids = config[key];
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim()) ||
        new Set(ids).size !== ids.length) throw new Error(`${key} must be an array of unique, nonempty IDs.`);
  }
  for (const [key, min, max] of [
    ['pollSeconds', 2, 3600], ['refreshSeconds', 60, 3600], ['usageMaxAgeSeconds', 60, 3600],
    ['failureMaxAgeHours', 1, 720], ['maxSwitchesPerHour', 1, 20], ['unknownResetCooldownSeconds', 60, 3600],
    ['writerReleaseWaitSeconds', 10, 3600],
  ] as const) {
    const value = config[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${key} must be an integer between ${min} and ${max}.`);
    }
  }
  const windows = config.codexWindows;
  if (windows !== null) {
    if (!windows || typeof windows !== 'object' || Array.isArray(windows) ||
        Object.keys(windows).some(key => !['providerIds', 'webhookPort', 'webhookTokenFile', 'activateOnReset', 'codexBinary'].includes(key))) {
      throw new Error('codexWindows must contain providerIds, webhookPort, and webhookTokenFile.');
    }
    const { providerIds, webhookPort, webhookTokenFile, activateOnReset, codexBinary } = windows as Record<string, unknown>;
    if (!Array.isArray(providerIds) || providerIds.length === 0 ||
        providerIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) ||
        new Set(providerIds).size !== providerIds.length) {
      throw new Error('codexWindows.providerIds must contain unique T3 instance IDs.');
    }
    if (typeof webhookPort !== 'number' || !Number.isInteger(webhookPort) || webhookPort < 1 || webhookPort > 65535 ||
        typeof webhookTokenFile !== 'string' || !isAbsolute(webhookTokenFile)) {
      throw new Error('codexWindows requires a valid webhookPort and an absolute webhookTokenFile path.');
    }
    if (activateOnReset !== undefined && typeof activateOnReset !== 'boolean') {
      throw new Error('codexWindows.activateOnReset must be a boolean.');
    }
    if (codexBinary !== undefined && (typeof codexBinary !== 'string' || !isAbsolute(codexBinary))) {
      throw new Error('codexWindows.codexBinary must be an absolute path.');
    }
  }
  for (const key of ['t3Home', 't3Command', 'pythonCommand'] as const) {
    if (config[key] !== undefined && typeof config[key] !== 'string') throw new Error(`${key} must be a string.`);
  }
  return config as Config;
}

function configuredOrder(config: Config, driver: string) {
  return (driver === 'antigravity' ? config.antigravityAccountOrder : config.accountOrder) ?? [];
}

function accountPool(providers: ProviderSnapshot[], config: Config, driver: string) {
  const order = configuredOrder(config, driver);
  return order.length ? order : providers.filter(p => p.driver === driver && p.enabled).map(p => p.instanceId);
}

export function shellEligible(thread: ThreadSnapshot, config: Config, state: State, now: number, driver = 'codex') {
  if (thread.status !== 'failed' || thread.lastErrorClass !== 'usage_limit' || thread.activeRunId ||
      thread.pendingRuntimeRequest || thread.archivedAt || thread.deletedAt ||
      (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
      thread.settledOverride === 'settled' || thread.lineage?.relationshipToParent === 'subagent') return false;
  if (config.projectIds.length && (!thread.projectId || !config.projectIds.includes(thread.projectId))) return false;
  if (config.threadIds.length && !config.threadIds.includes(thread.id)) return false;
  const order = configuredOrder(config, driver);
  if (order.length && !order.includes(thread.providerInstanceId)) return false;
  // Respect an explicit snooze, but allow T3's automatic usage-limit snooze.
  if (Date.parse(thread.snoozedUntil ?? '') > now && thread.limitRecovery?.runId !== thread.latestRunId) return false;
  const failedAt = Date.parse(thread.latestRunCompletedAt ?? '');
  return Number.isFinite(failedAt) && failedAt >= Date.parse(state.startedAt) &&
    now - failedAt <= config.failureMaxAgeHours * 3_600_000;
}

export function blockedRun(projection: ThreadProjection, shell: ThreadSnapshot) {
  const { thread, runs, runtimeRequests, turnItems } = projection;
  if (thread.archivedAt || thread.deletedAt || thread.settledOverride === 'settled' ||
      thread.providerInstanceId !== shell.providerInstanceId ||
      JSON.stringify(thread.modelSelection) !== JSON.stringify(shell.modelSelection) ||
      runtimeRequests.some(r => r.status === 'pending') ||
      runs.some(r => ['preparing', 'queued', 'starting', 'running', 'waiting'].includes(r.status))) return null;
  const run = runs.find(r => r.id === shell.latestRunId);
  if (!run?.providerInstanceId || run.status !== 'failed' || run.providerInstanceId !== thread.providerInstanceId) return null;
  const latest = runs.filter(r => r.status !== 'queued' && !(r.status === 'cancelled' && !r.startedAt))
    .sort((a, b) => (Date.parse(b.completedAt ?? '') - Date.parse(a.completedAt ?? '')) || (b.ordinal ?? NaN) - (a.ordinal ?? NaN))[0];
  if (latest?.id !== run.id) return null;
  const failure = turnItems.filter(i => i.type === 'error' && i.status === 'failed' &&
    i.runId === run.id && i.nodeId === run.rootNodeId)
    .sort((a, b) => Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? '') || (b.ordinal ?? NaN) - (a.ordinal ?? NaN) || b.id.localeCompare(a.id))[0]?.failure;
  if (failure?.class !== 'usage_limit') return null;
  const message = projection.messages.find(m => m.id === run.userMessageId);
  if (!message || message.idleCompaction) return null;
  // A context compaction is maintenance, not unfinished user work.
  if (turnItems.some(i => i.type === 'user_message' && i.messageId === run.userMessageId && i.idleCompaction)) return null;
  return { run: { ...run, providerInstanceId: run.providerInstanceId }, failure };
}

export function observeFailure(state: State, run: Pick<RunSnapshot, 'id'> & { providerInstanceId: string }, failure: Pick<Failure, 'resetAt'>, config: Config, now: number) {
  if (state.observedFailures[run.id]) return;
  state.observedFailures[run.id] = now;
  const current = state.cooldowns[run.providerInstanceId];
  state.cooldowns[run.providerInstanceId] = {
    runId: run.id, observedAt: now,
    until: Math.max(current?.until ?? 0, now + 60_000,
      Date.parse(failure.resetAt ?? '') || now + config.unknownResetCooldownSeconds * 1000),
  };
}

function identity(provider: ProviderSnapshot) {
  return provider.usageLimits?.credentialFingerprint ||
    (provider.auth?.email ? `${provider.auth.email}:${provider.auth.workspaceId ?? ''}` : provider.instanceId);
}

function antigravityWindows(windows: UsageWindow[], model: string) {
  const [family, ...modelParts] = model.toLowerCase().split('-');
  if (!['gemini', 'claude', 'gpt'].includes(family)) return windows;
  // Current snapshots use shared family buckets and Argon/Carbon buckets.
  // Older snapshots use model-family names, and unscoped windows still apply.
  return windows.filter(window => {
    const [windowFamily, scope] = typeof window.id === 'string' ? window.id.split('-') : [];
    if (windowFamily === '3p') return family === 'claude' || family === 'gpt';
    if (windowFamily === 'gemini') {
      return family === 'gemini' && (!['argon', 'carbon'].includes(scope) || modelParts.includes(scope));
    }
    if (windowFamily === 'claude' || windowFamily === 'gpt') return family === windowFamily;
    return true;
  });
}

export function accountReason(provider: ProviderSnapshot, selection: Pick<ModelSelection, 'model' | 'options'> & { runtimeMode?: string }, state: State, config: Config, now: number) {
  if (!SUPPORTED_DRIVERS.includes(provider.driver) || !provider.enabled || !provider.installed || provider.status !== 'ready' ||
      provider.availability === 'unavailable' || provider.auth?.status !== 'authenticated') return 'unavailable';
  const model = provider.models?.find(m => m.slug === selection.model);
  if (!model) return 'model unavailable';
  if (provider.supportedRuntimeModes && selection.runtimeMode && !provider.supportedRuntimeModes.includes(selection.runtimeMode)) return 'runtime mode unavailable';
  // T3's ProviderOptionSelections wire format is [{ id, value }]. Keep a
  // legacy dictionary readable, but never interpret array indices as IDs.
  const options = Array.isArray(selection.options)
    ? selection.options.map(option => [option?.id, option?.value])
    : Object.entries(selection.options ?? {});
  const seen = new Set();
  for (const [key, value] of options) {
    if (typeof key !== 'string' || seen.has(key) || !['string', 'boolean'].includes(typeof value)) return 'invalid model options';
    seen.add(key);
    const descriptor = model.capabilities?.optionDescriptors?.find(d => d.id === key);
    if (!descriptor || (descriptor.type === 'select' && !descriptor.options?.some(o => o.id === value))) return 'model options unavailable';
  }
  const limits = provider.usageLimits;
  if (!limits?.windows?.length || limits.unavailable) return 'usage unknown';
  const windows = provider.driver === 'antigravity' ? antigravityWindows(limits.windows, selection.model) : limits.windows;
  if (!windows.length) return 'usage unknown for this model';
  const checkedAt = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedAt) || now - checkedAt > config.usageMaxAgeSeconds * 1000) return 'usage stale';
  if (windows.some(w => !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent >= 100)) return 'quota exhausted';
  const cooldown = state.cooldowns[provider.instanceId];
  if (cooldown && (now < cooldown.until || checkedAt <= cooldown.observedAt)) return 'recent limit; awaiting fresh quota';
  return null;
}

export function accountDiagnostics(providers: ProviderSnapshot[], shell: ThreadSnapshot, state: State, config: Config, now: number) {
  const source = providers.find(p => p.instanceId === shell.providerInstanceId);
  if (!source || !SUPPORTED_DRIVERS.includes(source.driver)) return [];
  const ids = accountPool(providers, config, source.driver);
  return ids.map(id => {
    const provider = providers.find(p => p.instanceId === id);
    if (!provider) return { accountId: id, reason: 'account missing' };
    if (provider.driver !== source.driver) return { accountId: id, reason: 'different provider type' };
    let reason = accountReason(provider, { ...shell.modelSelection, runtimeMode: shell.runtimeMode }, state, config, now);
    if (id === shell.providerInstanceId) reason ??= 'current account';
    else if (identity(provider) === identity(source)) reason = 'same account identity';
    return { accountId: id, reason: reason ?? 'eligible' };
  });
}

export function pickAccount(providers: ProviderSnapshot[], shell: ThreadSnapshot, state: State, config: Config, now: number) {
  const source = providers.find(p => p.instanceId === shell.providerInstanceId);
  if (!source || !SUPPORTED_DRIVERS.includes(source.driver)) return null;
  const ordered = accountPool(providers, config, source.driver);
  const pivot = ordered.indexOf(shell.providerInstanceId);
  if (pivot < 0) return null;
  // Try the next account in the configured order, wrapping at the end.
  const chain = [...ordered.slice(pivot + 1), ...ordered.slice(0, pivot)];
  const selection = { ...shell.modelSelection, runtimeMode: shell.runtimeMode };
  const next = chain.map(id => providers.find(p => p.instanceId === id)).find(p => p?.driver === source.driver &&
    identity(p) !== identity(source) && !accountReason(p, selection, state, config, now));
  // If the whole pool was empty, the current account may refill first.
  if (!next && state.cooldowns[source.instanceId] && !accountReason(source, selection, state, config, now)) return source;
  return next ?? null;
}

export function makeCommand(thread: Pick<ThreadSnapshot, 'id' | 'modelSelection'>, run: Pick<RunSnapshot, 'id'>, targetId: string): ContinuationCommand {
  const key = createHash('sha256').update(`${thread.id}:${run.id}:${targetId}`).digest('hex').slice(0, 32);
  return {
    type: 'message.dispatch', commandId: `failover:${key}`, messageId: `failover-message:${key}`,
    threadId: thread.id, text: 'Continue the unfinished task from where it stopped because the previous account reached its usage limit. Check the current state before repeating any action.',
    attachments: [], createdBy: 'user', creationSource: 'mcp',
    modelSelection: { ...structuredClone(thread.modelSelection), instanceId: targetId },
    manualContinuationOfRunId: run.id, dispatchMode: { type: 'start_immediately' },
  };
}
