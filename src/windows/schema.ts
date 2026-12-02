import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const checks = sqliteTable('checks', {
  provider: text().primaryKey(),
  outcome: text().notNull(),
  failures: integer().notNull(),
  retryAt: integer().notNull(),
});

export const observedResets = sqliteTable('observed_resets', {
  account: text().primaryKey(),
  resetsAt: integer().notNull(),
});

export const resetAttempts = sqliteTable('reset_attempts', {
  account: text().notNull(),
  resetAt: integer().notNull(),
  claimedAt: integer().notNull(),
  submitted: integer({ mode: 'boolean' }).notNull().default(false),
  verified: integer({ mode: 'boolean' }).notNull().default(false),
}, table => [primaryKey({ columns: [table.account, table.resetAt] })]);

export const attempts = sqliteTable('attempts', {
  provider: text().notNull(),
  cycle: text().notNull(),
  verified: integer({ mode: 'boolean' }).notNull().default(false),
}, table => [primaryKey({ columns: [table.provider, table.cycle] })]);
