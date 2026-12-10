/**
 * Agent usage per user, for `dh-web usage`: who is spending the shared agent budget. It is for visibility only.
 * The cap itself is the Anthropic workspace's monthly spend limit, which Anthropic enforces.
 *
 * One row per API call (a chat turn can make several), with the token counts the API reported and a cost
 * estimated from list prices at that moment. The Anthropic Console has the exact figure.
 */

import type { DatabaseSync } from "node:sqlite";

export interface UsageEntry {
  kind: "chat" | "scan";
  model: string;
  input: number;
  output: number;
  cache_read: number;
  /** 5-minute cache writes (the agent only uses those). */
  cache_write: number;
}

interface Price {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  /** Above this many prompt tokens (input + cache reads + cache writes) the whole request pays `over`. */
  longPrompt?: { threshold: number; over: Omit<Price, "longPrompt"> };
}

/**
 * USD per million tokens (base input, output, cache hits, 5-minute cache writes), standard global routing.
 * From https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-10. Update with new models or prices.
 */
export const PRICES: Record<string, Price> = {
  "claude-haiku-5-5": {
    input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125,
    longPrompt: { threshold: 100_000, over: { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 } },
  },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
};

/** A model id as the API reports it (it may carry a date suffix) to its price, or undefined if unknown. */
export function priceOf(model: string): Price | undefined {
  const key = Object.keys(PRICES).find((id) => model === id || model.startsWith(`${id}-`));
  return key ? PRICES[key] : undefined;
}

/** Estimated USD for one API call, or null for a model without a known price. */
export function estimateCost(entry: Omit<UsageEntry, "kind">): number | null {
  const base = priceOf(entry.model);
  if (!base) return null;
  const prompt = entry.input + entry.cache_read + entry.cache_write;
  const price = base.longPrompt && prompt > base.longPrompt.threshold ? base.longPrompt.over : base;
  return (entry.input * price.input + entry.output * price.output + entry.cache_read * price.cache_read + entry.cache_write * price.cache_write) / 1e6;
}

const SCHEMA_VERSION = 1;

export function migrateUsageTable(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS deck_helper_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const row = db.prepare("SELECT value FROM deck_helper_meta WHERE key = 'usage_schema'").get() as { value: string } | undefined;
  const current = row ? Number(row.value) : 0;
  if (current > SCHEMA_VERSION) throw new Error(`The usage table is version ${current}, newer than this deck-helper. Update deck-helper.`);
  if (current === SCHEMA_VERSION) return;
  db.exec("BEGIN");
  try {
    db.exec(`CREATE TABLE agent_usage (
      user_id     TEXT NOT NULL,
      at          TEXT NOT NULL,
      kind        TEXT NOT NULL,
      model       TEXT NOT NULL,
      input       INTEGER NOT NULL,
      output      INTEGER NOT NULL,
      cache_read  INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      cost_usd    REAL
    );
    CREATE INDEX agent_usage_at ON agent_usage (at);`);
    db.prepare("INSERT OR REPLACE INTO deck_helper_meta (key, value) VALUES ('usage_schema', ?)").run(String(SCHEMA_VERSION));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function recordUsage(db: DatabaseSync, userId: string, entry: UsageEntry, at = new Date()): void {
  db.prepare(
    "INSERT INTO agent_usage (user_id, at, kind, model, input, output, cache_read, cache_write, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(userId, at.toISOString(), entry.kind, entry.model, entry.input, entry.output, entry.cache_read, entry.cache_write, estimateCost(entry));
}

export interface MonthlyUsage {
  userId: string;
  calls: number;
  /** All prompt tokens: input, cache reads and cache writes. */
  input: number;
  output: number;
  cost: number;
  /** Calls to models without a known price (not in cost). */
  unpriced: number;
}

/** Usage per user in one month (YYYY-MM, UTC), most expensive first. */
export function monthlyUsage(db: DatabaseSync, month: string): MonthlyUsage[] {
  migrateUsageTable(db);
  const rows = db
    .prepare(
      `SELECT user_id, count(*) AS calls, sum(input + cache_read + cache_write) AS input, sum(output) AS output,
              coalesce(sum(cost_usd), 0) AS cost, sum(cost_usd IS NULL) AS unpriced
       FROM agent_usage WHERE substr(at, 1, 7) = ? GROUP BY user_id ORDER BY cost DESC`,
    )
    .all(month) as { user_id: string; calls: number; input: number; output: number; cost: number; unpriced: number }[];
  return rows.map((row) => ({
    userId: row.user_id, calls: Number(row.calls), input: Number(row.input), output: Number(row.output), cost: Number(row.cost), unpriced: Number(row.unpriced),
  }));
}
