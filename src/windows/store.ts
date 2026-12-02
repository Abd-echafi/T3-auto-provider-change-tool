import { Database } from "bun:sqlite";
import { and, between, eq, lt, lte, sql } from "drizzle-orm";
import { drizzle, type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite";
import { WINDOW_MS } from "./provider";
import { attempts, checks, observedResets, resetAttempts } from "./schema";

const RESET_TIMESTAMP_TOLERANCE_MS = 60_000;

type CheckState = Omit<typeof checks.$inferSelect, "provider">;

export class StateStore {
  private readonly db: ReturnType<typeof drizzle>;
  private readonly lock: Database | undefined;

  constructor(path: string) {
    this.lock = path === ":memory:" ? undefined : acquireStateLock(path + ".lock");
    let db: Database | undefined;
    try {
      db = new Database(path);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS checks (
          provider TEXT PRIMARY KEY,
          outcome TEXT NOT NULL,
          failures INTEGER NOT NULL,
          retryAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS observed_resets (
          account TEXT PRIMARY KEY,
          resetsAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reset_attempts (
          account TEXT NOT NULL,
          resetAt INTEGER NOT NULL,
          claimedAt INTEGER NOT NULL,
          submitted INTEGER NOT NULL DEFAULT 0,
          verified INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (account, resetAt)
        );
        CREATE TABLE IF NOT EXISTS attempts (
          provider TEXT NOT NULL,
          cycle TEXT NOT NULL,
          verified INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (provider, cycle)
        );
      `);
      this.db = drizzle({ client: db });
    } catch (error) {
      try {
        db?.close();
      } finally {
        this.lock?.close();
      }
      throw error;
    }
  }

  readCheck(provider: string): CheckState | null {
    return this.db.select({
      outcome: checks.outcome, failures: checks.failures, retryAt: checks.retryAt,
    }).from(checks).where(eq(checks.provider, provider)).get() ?? null;
  }

  recordCheck(provider: string, check: CheckState): void {
    upsertCheck(this.db, provider, check);
  }

  claim(provider: string, cycle: string): boolean {
    return this.db.insert(attempts).values({ provider, cycle }).onConflictDoNothing().run().changes === 1;
  }

  verify(provider: string, cycle: string): boolean {
    return this.db.update(attempts).set({ verified: true }).where(and(
      eq(attempts.provider, provider), eq(attempts.cycle, cycle), eq(attempts.verified, false),
    )).run().changes === 1;
  }

  retryRejected(provider: string, cycle: string, check: CheckState): void {
    this.db.transaction(tx => {
      tx.delete(attempts).where(and(eq(attempts.provider, provider), eq(attempts.cycle, cycle))).run();
      upsertCheck(tx, provider, check);
    });
  }

  lastObservedReset(account: string): number | undefined {
    return this.db.select({ resetsAt: observedResets.resetsAt })
      .from(observedResets).where(eq(observedResets.account, account)).get()?.resetsAt;
  }

  hasResetAttempt(account: string, resetAt: number): boolean {
    return this.db.select({ resetAt: resetAttempts.resetAt }).from(resetAttempts)
      .where(and(eq(resetAttempts.account, account), eq(resetAttempts.resetAt, resetAt))).get() !== undefined;
  }

  claimReset(account: string, resetAt: number, claimedAt: number): boolean {
    return this.db.insert(resetAttempts).select(
      this.db.select({
        account: observedResets.account,
        resetAt: observedResets.resetsAt,
        claimedAt: sql<number>`${claimedAt}`.as("claimedAt"),
        submitted: sql<boolean>`0`.as("submitted"),
        verified: sql<boolean>`0`.as("verified"),
      }).from(observedResets).where(and(eq(observedResets.account, account), eq(observedResets.resetsAt, resetAt))),
    ).onConflictDoNothing().run().changes === 1;
  }

  markResetSubmitted(account: string, resetAt: number): void {
    this.db.update(resetAttempts).set({ submitted: true })
      .where(and(eq(resetAttempts.account, account), eq(resetAttempts.resetAt, resetAt))).run();
  }

  observeActiveReset(account: string, resetsAt: number, checkedAt: number, usageObserved: boolean):
    "verified" | "active" | "unconfirmed" {
    return this.db.transaction(tx => {
      const startedAt = resetsAt - WINDOW_MS;
      const matchingAttempt = tx.select({
        resetAt: resetAttempts.resetAt, verified: resetAttempts.verified,
      }).from(resetAttempts).where(and(
        eq(resetAttempts.account, account),
        lte(resetAttempts.claimedAt, checkedAt),
        usageObserved ? undefined : eq(resetAttempts.submitted, true),
        lt(resetAttempts.resetAt, resetsAt),
        between(resetAttempts.claimedAt, startedAt - RESET_TIMESTAMP_TOLERANCE_MS, startedAt + RESET_TIMESTAMP_TOLERANCE_MS),
      )).limit(1).get();

      if (usageObserved || matchingAttempt) {
        tx.insert(observedResets).values({ account, resetsAt }).onConflictDoUpdate({
          target: observedResets.account,
          set: { resetsAt },
          setWhere: lt(observedResets.resetsAt, resetsAt),
        }).run();
      }
      if (!matchingAttempt) return usageObserved ? "active" : "unconfirmed";
      if (matchingAttempt.verified) return "active";
      tx.update(resetAttempts).set({ verified: true }).where(and(
        eq(resetAttempts.account, account), eq(resetAttempts.resetAt, matchingAttempt.resetAt),
      )).run();
      return "verified";
    });
  }

  close(): void {
    try {
      this.db.$client.close();
    } finally {
      this.lock?.close();
    }
  }
}

function upsertCheck(db: Pick<SQLiteBunDatabase, "insert">, provider: string, check: CheckState): void {
  db.insert(checks).values({ provider, ...check }).onConflictDoUpdate({
    target: checks.provider, set: check,
  }).run();
}

function acquireStateLock(path: string): Database {
  const lock = new Database(path);
  try {
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    return lock;
  } catch {
    lock.close();
    throw new Error("Could not acquire scheduler state lock");
  }
}
