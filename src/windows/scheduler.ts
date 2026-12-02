import { ProviderFailure, WINDOW_MS, WINDOW_SAMPLE_INTERVAL_MS, type ActiveWindow, type InactiveWindow, type Provider, type ResetCandidate, type ResetActivationResult, type WindowStatus } from "./provider";
import type { StateStore } from "./store";

const CHECK_INTERVAL_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;

export type SchedulerLog = (provider: string, outcome: string) => void;

export class Scheduler {
  private readonly providers: Map<string, Provider>;
  private readonly zeroUsageSamples = new Map<string, { resetsAt: number; checkedAt: number }>();
  private readonly inFlightChecks = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(
    providers: Provider[],
    private readonly store: StateStore,
    private readonly log: SchedulerLog,
    private readonly now = Date.now,
  ) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
    if (this.providers.size !== providers.length) throw new Error("Duplicate provider ID");
  }

  hasProvider(id: string): boolean {
    return this.providers.has(id);
  }

  start(intervalMs = CHECK_INTERVAL_MS): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setInterval(() => void this.check(), intervalMs);
    void this.check();
  }

  async check(id?: string): Promise<void> {
    if (this.stopped) return;
    const providers = id === undefined ? this.providers.values() : [this.providers.get(id)];
    const checks: Promise<void>[] = [];
    for (const provider of providers) {
      if (provider?.enabled) checks.push(this.checkProvider(provider));
    }
    await Promise.all(checks);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.all(this.inFlightChecks.values());
  }

  private checkProvider(provider: Provider): Promise<void> {
    const { id } = provider;
    const inFlight = this.inFlightChecks.get(id);
    if (inFlight) return inFlight;

    const check = Promise.resolve()
      .then(() => this.checkWindow(provider))
      .catch(() => { this.log(id, "scheduler-error"); })
      .finally(() => this.inFlightChecks.delete(id));
    this.inFlightChecks.set(id, check);
    return check;
  }

  private async checkWindow(provider: Provider): Promise<void> {
    const { id } = provider;
    if ((this.store.readCheck(id)?.retryAt ?? 0) > this.now()) return;

    const status = await this.readWindow(provider);
    if (!status) return;

    switch (status.kind) {
      case "active":
        if (status.resetsAt > this.now()) {
          if (this.recordCountdown(id, status)) return;
          const account = status.account;
          if (account?.probeFullWindow) {
            await this.activateAfterReset(provider, {
              kind: "reset-candidate", accountKey: account.key, checkedAt: account.checkedAt,
            });
            return;
          }
        }
        this.recordOutcome(id, "inactive-state-unavailable");
        return;
      case "unknown":
        this.recordOutcome(id, status.reason);
        return;
      case "inactive":
        await this.activateWindow(provider, status);
        return;
      case "reset-candidate":
        await this.activateAfterReset(provider, status);
    }
  }

  private async activateWindow(provider: Provider, status: InactiveWindow): Promise<void> {
    const { id } = provider;
    const { cycleId, durationMs, quotaAllowsActivation } = status;
    if (durationMs !== WINDOW_MS || !cycleId) {
      this.recordOutcome(id, "inactive-state-unavailable");
      return;
    }
    if (quotaAllowsActivation !== true || !provider.activate) {
      this.recordOutcome(id, quotaAllowsActivation ? "activation-unavailable" : "quota-blocked");
      return;
    }
    if (this.stopped) return;
    if (!this.store.claim(id, cycleId)) {
      this.recordOutcome(id, "awaiting-countdown");
      return;
    }

    let result;
    try {
      result = await provider.activate(cycleId, "Hello");
    } catch (error) {
      this.log(id, "submission-unconfirmed");
      this.defer(id, error);
      return;
    }
    if (result.kind === "rejected") {
      this.defer(id, result.failure, cycleId);
      return;
    }

    this.recordOutcome(id, "awaiting-countdown");
    const updated = await this.readWindow(provider);
    if (updated?.kind === "active" && updated.resetsAt > this.now()) {
      this.recordCountdown(id, updated);
    }
  }

  private async activateAfterReset(provider: Provider, candidate: ResetCandidate): Promise<void> {
    const { id } = provider;
    const { accountKey, checkedAt } = candidate;
    const resetAt = this.store.lastObservedReset(accountKey);
    if (resetAt === undefined || resetAt > checkedAt || checkedAt - resetAt >= WINDOW_MS || !provider.activateAfterReset) {
      this.recordOutcome(id, "inactive-state-unavailable");
      return;
    }
    if (this.store.hasResetAttempt(accountKey, resetAt)) {
      this.recordOutcome(id, "awaiting-countdown");
      return;
    }
    if (this.stopped) return;

    let claimed = false;
    let result: ResetActivationResult;
    try {
      result = await provider.activateAfterReset(accountKey, resetAt, () => {
        if (this.stopped) return false;
        claimed = this.store.claimReset(accountKey, resetAt, this.now());
        return claimed;
      });
    } catch (error) {
      if (claimed) this.log(id, "submission-unconfirmed");
      this.defer(id, error);
      return;
    }
    if (result !== "submitted") {
      this.recordOutcome(id, result === "already-attempted" ? "awaiting-countdown" : result);
      return;
    }

    this.store.markResetSubmitted(accountKey, resetAt);
    this.recordOutcome(id, "awaiting-countdown");
    const updated = await this.readWindow(provider);
    if (updated?.kind === "active" && updated.resetsAt > this.now()) this.recordCountdown(id, updated);
  }

  private async readWindow(provider: Provider): Promise<WindowStatus | undefined> {
    try {
      return await provider.readWindow();
    } catch (error) {
      this.defer(provider.id, error);
    }
  }

  private recordCountdown(id: string, status: ActiveWindow): boolean {
    if (status.cycleId && this.store.verify(id, status.cycleId)) {
      this.log(id, "countdown-verified");
    }
    if (status.account) {
      const { key, checkedAt, usageObserved } = status.account;
      if (usageObserved) this.zeroUsageSamples.delete(key);
      else {
        // A zero-usage timer must hold still across fresh readings before it can verify a send.
        const previous = this.zeroUsageSamples.get(key);
        if (!previous || previous.resetsAt !== status.resetsAt) {
          this.zeroUsageSamples.set(key, { resetsAt: status.resetsAt, checkedAt });
          return false;
        }
        if (checkedAt - previous.checkedAt < WINDOW_SAMPLE_INTERVAL_MS) return false;
      }
      const countdown = this.store.observeActiveReset(key, status.resetsAt, checkedAt, usageObserved);
      if (countdown === "verified") this.log(id, "countdown-verified");
      if (countdown === "unconfirmed") return false;
    }
    this.recordOutcome(id, "active");
    return true;
  }

  private recordOutcome(id: string, outcome: string): void {
    const prior = this.store.readCheck(id);
    if (prior?.outcome === outcome && prior.failures === 0) return;
    this.store.recordCheck(id, { outcome, failures: 0, retryAt: 0 });
    if (prior?.outcome !== outcome) this.log(id, outcome);
  }

  private defer(id: string, error: unknown, rejectedCycle?: string): void {
    const failure = error instanceof ProviderFailure ? error : new ProviderFailure("unavailable");
    const failures = Math.min((this.store.readCheck(id)?.failures ?? 0) + 1, 7);
    const delay = Math.min(MAX_BACKOFF_MS, CHECK_INTERVAL_MS * 2 ** (failures - 1));
    const outcome = failure.kind;
    const retryAt = this.now() + Math.max(delay, failure.retryAfterMs);
    const check = { outcome, failures, retryAt };
    if (rejectedCycle === undefined) this.store.recordCheck(id, check);
    else this.store.retryRejected(id, rejectedCycle, check);
    this.log(id, outcome);
  }
}
