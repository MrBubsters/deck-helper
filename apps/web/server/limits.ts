/**
 * Where the login limits (auth.ts) and the daily email cap (mail.ts) keep their counts.
 *
 * A hosted deck-helper keeps them in its PostgreSQL database (databaseLimitStore), so every site on that database
 * (prod and dev) counts together: login codes from one site work on the other, so per-email limits that each site
 * counted alone would let a guesser, or a flood of code requests, have the full allowance once per site.
 *
 * A count is a list of times per bucket (what is counted, e.g. "wrong-codes-per-email") and key (whose: an email,
 * a client address). Every check-then-record runs in `exclusive`, which holds a database lock, so two requests on
 * two sites can't both pass a limit before either records its try.
 */

import { migrateSchema, transaction, type Pool } from "@deck-helper/store-postgres";

export interface LimitCounters {
  /** The times (ms since the epoch) recorded for this key at or after `since`, oldest first. */
  times(bucket: string, key: string, since: number): Promise<number[]>;
  add(bucket: string, key: string, at: number): Promise<void>;
  /** Forgets every time recorded for this key. */
  clear(bucket: string, key: string): Promise<void>;
  /** Forgets this key's most recent time. */
  removeNewest(bucket: string, key: string): Promise<void>;
  /** Forgets everything recorded before `before`, in every bucket (old counts no limit looks at). */
  forgetBefore(before: number): Promise<void>;
}

export interface LimitStore {
  /** Runs fn with the counts to itself (no other request, on any site sharing the store, runs one meanwhile). */
  exclusive<T>(fn: (counters: LimitCounters) => Promise<T>): Promise<T>;
}

/** Serializes every limit check across sites. Login traffic is tiny, so one lock for all of it costs nothing. */
const LIMITS_LOCK = 0x64686c6d; // "dhlm"

const MIGRATIONS = [
  "",
  `CREATE TABLE login_limits (
     bucket text NOT NULL,
     key    text NOT NULL,
     at     bigint NOT NULL
   );
   CREATE INDEX login_limits_key ON login_limits (bucket, key, at);
   CREATE INDEX login_limits_at ON login_limits (at);`,
];

/** The counts in the database, shared by every site on it. The table is created on first use. */
export function databaseLimitStore(pool: Pool): LimitStore {
  let ready: Promise<void> | null = null;
  return {
    async exclusive(fn) {
      ready ??= migrateSchema(pool, "limits_schema", MIGRATIONS).catch((e) => {
        ready = null;
        throw e;
      });
      await ready;
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock($1)", [LIMITS_LOCK]);
        return fn({
          async times(bucket, key, since) {
            const { rows } = await client.query<{ at: string }>(
              "SELECT at FROM login_limits WHERE bucket = $1 AND key = $2 AND at >= $3 ORDER BY at", [bucket, key, since]);
            return rows.map((row) => Number(row.at));
          },
          async add(bucket, key, at) {
            await client.query("INSERT INTO login_limits (bucket, key, at) VALUES ($1, $2, $3)", [bucket, key, at]);
          },
          async clear(bucket, key) {
            await client.query("DELETE FROM login_limits WHERE bucket = $1 AND key = $2", [bucket, key]);
          },
          async removeNewest(bucket, key) {
            await client.query(
              `DELETE FROM login_limits WHERE ctid = (SELECT ctid FROM login_limits WHERE bucket = $1 AND key = $2 ORDER BY at DESC LIMIT 1)`,
              [bucket, key]);
          },
          async forgetBefore(before) {
            await client.query("DELETE FROM login_limits WHERE at < $1", [before]);
          },
        });
      });
    },
  };
}

/** The counts in this process's memory (one site; tests of the limit logic). */
export function memoryLimitStore(): LimitStore {
  const entries = new Map<string, number[]>();
  const id = (bucket: string, key: string) => `${bucket}\u0000${key}`;
  let queue: Promise<unknown> = Promise.resolve();
  const counters: LimitCounters = {
    async times(bucket, key, since) {
      return (entries.get(id(bucket, key)) ?? []).filter((at) => at >= since).sort((a, b) => a - b);
    },
    async add(bucket, key, at) {
      entries.set(id(bucket, key), [...(entries.get(id(bucket, key)) ?? []), at]);
    },
    async clear(bucket, key) {
      entries.delete(id(bucket, key));
    },
    async removeNewest(bucket, key) {
      const list = [...(entries.get(id(bucket, key)) ?? [])].sort((a, b) => a - b);
      list.pop();
      if (list.length) entries.set(id(bucket, key), list);
      else entries.delete(id(bucket, key));
    },
    async forgetBefore(before) {
      for (const [k, list] of entries) {
        const kept = list.filter((at) => at >= before);
        if (kept.length) entries.set(k, kept);
        else entries.delete(k);
      }
    },
  };
  return {
    exclusive<T>(fn: (c: LimitCounters) => Promise<T>): Promise<T> {
      const run = queue.then(() => fn(counters));
      queue = run.catch(() => {});
      return run;
    },
  };
}
