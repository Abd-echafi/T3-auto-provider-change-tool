import type { ProviderSnapshot as T3Provider } from '@/protocol.ts';
import { createHash } from 'node:crypto';
import { ProviderFailure, WINDOW_MINUTES, showsFullWindow, type Provider, type ResetActivator, type WindowStatus } from './provider';

export const WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;

export function codexAccountKey(email: unknown, workspace: unknown): string | undefined {
  if (typeof email !== 'string' || !email.trim() || typeof workspace !== 'string' || !workspace.trim()) return;
  return createHash('sha256').update(JSON.stringify([email.trim().toLowerCase(), workspace])).digest('hex');
}

export type { ProviderSnapshot as T3Provider } from '@/protocol.ts';

export interface CatalogClient {
  readonly connected: unknown;
  runtimeUnchanged(): Promise<boolean>;
  connect(): Promise<unknown>;
  close(): Promise<void>;
  refreshProviders(): Promise<unknown>;
  getConfig(): Promise<{ providers: T3Provider[] }>;
}

export function readCodexWindow(provider: T3Provider | undefined, now: number, maxAgeMs: number, activationEnabled = false): WindowStatus {
  if (provider?.driver !== 'codex') return { kind: 'unknown', reason: 'provider-unavailable' };
  if (!provider.enabled) return { kind: 'unknown', reason: 'provider-disabled' };
  if (provider.auth?.status !== 'authenticated') {
    throw new ProviderFailure(provider.auth?.status === 'unknown' ? 'unavailable' : 'authentication');
  }
  if (!provider.installed || provider.status !== 'ready' || provider.availability === 'unavailable') {
    throw new ProviderFailure('unavailable');
  }
  const limits = provider.usageLimits;
  const checkedAt = Date.parse(limits?.checkedAt ?? '');
  if (!limits || limits.unavailable || !Number.isFinite(checkedAt) || now - checkedAt > maxAgeMs || checkedAt > now) {
    throw new ProviderFailure('unavailable');
  }
  const [window, duplicate] = limits.windows.filter(window => window.windowDurationMins === WINDOW_MINUTES);
  if (!window || duplicate) return { kind: 'unknown', reason: 'five-hour-window-unavailable' };
  const resetsAt = Date.parse(window.resetsAt ?? '');
  const accountKey = activationEnabled && provider.auth.type === 'chatgpt'
    ? codexAccountKey(provider.auth.email, provider.auth.workspaceId)
    : undefined;
  const usageObserved = window.usedPercent > 0 && window.usedPercent <= 100;
  const [weekly, duplicateWeekly] = limits.windows.filter(window => window.windowDurationMins === WEEKLY_WINDOW_MINUTES);
  const hasWeeklyQuota = weekly && !duplicateWeekly && weekly.usedPercent >= 0 && weekly.usedPercent < 100;
  if (resetsAt > now && accountKey && (usageObserved || window.usedPercent === 0)) {
    const probeFullWindow = !usageObserved && Boolean(hasWeeklyQuota) && showsFullWindow(resetsAt, checkedAt);
    return { kind: 'active', resetsAt, account: { key: accountKey, checkedAt, usageObserved, probeFullWindow } };
  }
  if (resetsAt > now && usageObserved) return { kind: 'active', resetsAt };

  if (accountKey && window.usedPercent === 0 && hasWeeklyQuota && (window.resetsAt == null || resetsAt <= now)) {
    return { kind: 'reset-candidate', accountKey, checkedAt };
  }
  return { kind: 'unknown', reason: 'inactive-state-unavailable' };
}

export class T3WindowSource {
  private client?: CatalogClient;
  private inFlightRefresh?: Promise<T3Provider[]>;

  constructor(
    private readonly createClient: () => CatalogClient,
    private readonly maxAgeMs: number,
    private readonly now = Date.now,
    private readonly activate?: (id: string, ...args: Parameters<ResetActivator>) => ReturnType<ResetActivator>,
  ) {}

  provider(id: string): Provider {
    const activate = this.activate;
    return {
      id,
      enabled: true,
      readWindow: async () => {
        const providers = await this.catalog();
        return readCodexWindow(providers.find(provider => provider.instanceId === id), this.now(), this.maxAgeMs, Boolean(activate));
      },
      activateAfterReset: activate ? (accountKey, resetAt, claim) => activate(id, accountKey, resetAt, claim) : undefined,
    };
  }

  private catalog(): Promise<T3Provider[]> {
    return this.inFlightRefresh ??= this.refreshCatalog().finally(() => {
      this.inFlightRefresh = undefined;
    });
  }

  private async refreshCatalog(): Promise<T3Provider[]> {
    if (!this.client?.connected || !await this.client.runtimeUnchanged()) {
      await this.client?.close();
      this.client = this.createClient();
      await this.client.connect();
    }
    await this.client.refreshProviders();
    return (await this.client.getConfig()).providers;
  }

  async close(): Promise<void> {
    await this.client?.close();
  }
}
