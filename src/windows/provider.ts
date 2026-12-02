export const WINDOW_MINUTES = 5 * 60;
export const WINDOW_MS = WINDOW_MINUTES * 60_000;
export const WINDOW_SAMPLE_INTERVAL_MS = 3000;

export function showsFullWindow(resetsAt: number, checkedAt: number): boolean {
  return Math.abs(resetsAt - checkedAt - WINDOW_MS) <= 5000;
}

export type ActiveWindow = {
  kind: "active"; resetsAt: number; cycleId?: string;
  account?: { key: string; checkedAt: number; usageObserved: boolean; probeFullWindow?: boolean };
};
export type ResetCandidate = { kind: "reset-candidate"; accountKey: string; checkedAt: number };
export type ResetActivationResult = "submitted" | "already-attempted" | "countdown-already-active" | "quota-blocked";
export type InactiveWindow = { kind: "inactive"; durationMs: number; cycleId: string; quotaAllowsActivation: boolean };
type UnknownWindowReason =
  | "inactive-state-unavailable"
  | "five-hour-window-unavailable"
  | "provider-disabled"
  | "provider-unavailable";

export type WindowStatus = ActiveWindow | InactiveWindow | ResetCandidate | { kind: "unknown"; reason: UnknownWindowReason };

export type FailureKind = "authentication" | "rate-limit" | "unavailable";

export class ProviderFailure extends Error {
  constructor(readonly kind: FailureKind, readonly retryAfterMs = 0) {
    super(kind);
  }
}

export type ActivationResult =
  | { kind: "submitted" }
  | { kind: "rejected"; failure: ProviderFailure };

export type ResetActivator = (accountKey: string, resetAt: number, claim: () => boolean) => Promise<ResetActivationResult>;

export interface Provider {
  id: string;
  enabled: boolean;
  readWindow(): Promise<WindowStatus>;
  // A sender must enforce the expected cycle, inactivity, and quota at submission.
  // Reject only when the provider guarantees the request was never accepted.
  activate?(cycleId: string, message: "Hello"): Promise<ActivationResult>;
  activateAfterReset?: ResetActivator;
}
