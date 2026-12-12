/**
 * PostgreSQL deck store (see core's store.ts), on the `pg` driver. Run deck-helper with
 *
 *   DECKHELPER_DATABASE_URL=postgres://deckhelper:secret@db.example.lan:5432/deckhelper
 *
 * and every front end keeps decks here instead of in deck files, so several sites (e.g. prod and dev) see the same
 * decks. The hosted web app keeps its accounts, sessions and agent usage in the same database (apps/web/server).
 *
 * Tables (created and upgraded on connect, see MIGRATIONS):
 *
 *   decks        owner_id, slug (primary key together), data (the deck file's JSON, as written), version, updated_at
 *   deck_covers  owner_id, name (primary key together), type (image MIME type), bytes, created_at
 *
 * `owner_id` is the account id of the hosted web app's user the deck belongs to, or '' for decks with no owner
 * (a database without accounts, or decks moved in before accounts existed: `dh-web users claim-decks` gives them
 * to an account). A PostgresStore is opened for one owner and every statement it runs is limited to that owner.
 *
 * `data` is `json`, not `jsonb`: it keeps the deck file's text, key order included, so exports write back the same
 * files. Writes are versioned: a save from a deck loaded at an older version is refused (DeckConflict).
 */

import pg from "pg";
import { DeckConflict, redactUrl, type DeckFile, type DeckJson, type DeckStore, type PutOptions, type StoredDeck } from "@deck-helper/core";

export type Pool = pg.Pool;
type Queryable = pg.Pool | pg.PoolClient;

/** Serializes schema changes when two sites start at once. */
const SCHEMA_LOCK = 0x64656b68; // "dekh"

/**
 * Schema versions, recorded under 'deck_schema' in deck_helper_meta. Version 1 is the store as PR #45 shipped it
 * (no owners, no meta table), so its statements are IF NOT EXISTS: a database it made already has those tables.
 */
const MIGRATIONS: string[] = [
  "",
  `CREATE TABLE IF NOT EXISTS decks (
     slug       text PRIMARY KEY,
     data       json NOT NULL,
     version    bigint NOT NULL DEFAULT 1,
     updated_at timestamptz NOT NULL DEFAULT now()
   );
   CREATE TABLE IF NOT EXISTS deck_covers (
     name       text PRIMARY KEY,
     type       text NOT NULL,
     bytes      bytea NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   );`,
  // owners: existing decks and covers get '' (no owner)
  `ALTER TABLE decks ADD COLUMN owner_id text NOT NULL DEFAULT '';
   ALTER TABLE decks DROP CONSTRAINT decks_pkey;
   ALTER TABLE decks ADD PRIMARY KEY (owner_id, slug);
   ALTER TABLE deck_covers ADD COLUMN owner_id text NOT NULL DEFAULT '';
   ALTER TABLE deck_covers DROP CONSTRAINT deck_covers_pkey;
   ALTER TABLE deck_covers ADD PRIMARY KEY (owner_id, name);`,
];

/** Runs `fn` with one connection inside a transaction; rolls back if it throws. */
export async function transaction<T>(pool: Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Brings one set of tables up to date, holding the schema lock. Every package that keeps tables here (the decks,
 * the web app's usage) has its own key in deck_helper_meta and its own list of migrations; index 0 is unused.
 */
export async function migrateSchema(pool: Pool, key: string, migrations: string[]): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK]);
    await client.query("CREATE TABLE IF NOT EXISTS deck_helper_meta (key text PRIMARY KEY, value text NOT NULL)");
    const { rows } = await client.query<{ value: string }>("SELECT value FROM deck_helper_meta WHERE key = $1", [key]);
    const current = rows.length ? Number(rows[0].value) : 0;
    const latest = migrations.length - 1;
    if (current > latest) throw new Error(`the database's ${key} is version ${current}; this deck-helper knows up to ${latest} (update it)`);
    if (current === latest) return;
    for (let version = current + 1; version <= latest; version++) await client.query(migrations[version]);
    await client.query(
      "INSERT INTO deck_helper_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [key, String(latest)],
    );
  });
}

/** A connection pool. The hosted web app makes one per process and shares it: decks, accounts, sessions, usage. */
export function createPool(url: string, opts: { max?: number } = {}): Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: opts.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true, // a CLI run can exit without close()
  });
  pool.on("error", (e) => console.error(`deck-helper: database connection error: ${e.message}`)); // an idle client dropped
  return pool;
}

/** Creates or upgrades the deck tables. */
export const migrateDecks = (pool: Pool) => migrateSchema(pool, "deck_schema", MIGRATIONS);

const hasUserTable = async (db: Queryable) =>
  !!(await db.query<{ t: string | null }>(`SELECT to_regclass('public."user"')::text AS t`)).rows[0].t;

/** Whether the hosted web app has made accounts in this database (better-auth's "user" table has rows). */
export async function hasAccounts(db: Queryable): Promise<boolean> {
  return (await hasUserTable(db)) && (await db.query(`SELECT 1 FROM "user" LIMIT 1`)).rows.length > 0;
}

/** The account id for an email, or null. */
export async function accountId(db: Queryable, email: string): Promise<string | null> {
  if (!(await hasUserTable(db))) return null;
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM "user" WHERE lower(email) = lower($1)`, [email.trim()]);
  return rows[0]?.id ?? null;
}

type Row = { slug: string; data: DeckJson; version: string };
const conflict = {
  changed: (slug: string) => new DeckConflict(`Deck '${slug}' changed elsewhere since it was loaded (another site, the CLI or the agent); reload it and try again`),
  gone: (slug: string) => new DeckConflict(`Deck '${slug}' changed or was removed elsewhere; reload it and try again`),
  taken: (slug: string) => new DeckConflict(`Deck '${slug}' already exists (it was just created elsewhere); pick another name or reload`),
};

export class PostgresStore implements DeckStore {
  readonly kind = "postgres";
  readonly location: string;
  /** The account id whose decks this store holds; '' for decks with no owner. */
  readonly owner: string;
  private readonly pool: Pool;
  private readonly ownsPool: boolean;

  private constructor(pool: Pool, location: string, owner: string, ownsPool: boolean) {
    if (typeof owner !== "string") throw new Error("PostgresStore needs an owner ('' for no owner)");
    this.pool = pool;
    this.location = location;
    this.owner = owner;
    this.ownsPool = ownsPool;
  }

  /**
   * Connects, creates or upgrades the tables, and opens the store for one owner: the account with `ownerEmail`, or
   * the decks with no owner. Without an email it refuses once the database has accounts, so a front end without a
   * login never works on the unowned decks by mistake.
   */
  static async open(url: string, opts: { ownerEmail?: string; max?: number } = {}): Promise<PostgresStore> {
    const pool = createPool(url, { max: opts.max ?? 5 });
    const where = redactUrl(url);
    try {
      await migrateDecks(pool);
      let owner = "";
      if (opts.ownerEmail) {
        const id = await accountId(pool, opts.ownerEmail);
        if (!id) throw new Error(`DECKHELPER_OWNER=${opts.ownerEmail} isn't an account in this database (see \`dh-web users list\`)`);
        owner = id;
      } else if (await hasAccounts(pool)) {
        throw new Error("this database has accounts, so say whose decks to use: set DECKHELPER_OWNER=<your account's email>");
      }
      return new PostgresStore(pool, where, owner, true);
    } catch (e) {
      await pool.end().catch(() => {});
      throw new Error(`Could not open the deck database at ${where}: ${(e as Error).message}`);
    }
  }

  /** A store on a pool someone else manages (the hosted web app's), for one owner. close() leaves the pool open. */
  static forPool(pool: Pool, owner: string, location = "the deck database"): PostgresStore {
    return new PostgresStore(pool, location, owner, false);
  }

  async get(slug: string): Promise<StoredDeck | null> {
    const { rows } = await this.pool.query<Row>("SELECT slug, data, version FROM decks WHERE owner_id = $1 AND slug = $2", [this.owner, slug]);
    return rows[0] ? { slug: rows[0].slug, data: rows[0].data, version: String(rows[0].version) } : null;
  }

  async has(slug: string) {
    return (await this.pool.query("SELECT 1 FROM decks WHERE owner_id = $1 AND slug = $2", [this.owner, slug])).rows.length > 0;
  }

  // COLLATE "C" sorts by code point, like the file store's directory listing.
  async slugs() {
    const { rows } = await this.pool.query<{ slug: string }>(`SELECT slug FROM decks WHERE owner_id = $1 ORDER BY slug COLLATE "C"`, [this.owner]);
    return rows.map((r) => r.slug);
  }

  async all() {
    const { rows } = await this.pool.query<Row>(`SELECT slug, data, version FROM decks WHERE owner_id = $1 ORDER BY slug COLLATE "C"`, [this.owner]);
    return rows.map((r) => ({ slug: r.slug, data: r.data, version: String(r.version) }));
  }

  async put(slug: string, data: DeckFile, opts: PutOptions = {}): Promise<string> {
    // Sent as text and cast by the server, so the driver never encodes it a second time.
    const json = JSON.stringify(data, null, 2);
    const expected = opts.expected ?? null;
    const overwrite = !!opts.overwrite;
    const owner = this.owner;
    const upsert = (db: Queryable) => db.query<{ version: string }>(
      `INSERT INTO decks (owner_id, slug, data) VALUES ($1, $2, $3::text::json)
       ON CONFLICT (owner_id, slug) DO UPDATE SET data = excluded.data, version = decks.version + 1, updated_at = now()
       RETURNING version`, [owner, slug, json]);
    const create = (db: Queryable) => db.query<{ version: string }>(
      `INSERT INTO decks (owner_id, slug, data) VALUES ($1, $2, $3::text::json)
       ON CONFLICT (owner_id, slug) DO NOTHING RETURNING version`, [owner, slug, json]);

    if (opts.from && opts.from !== slug) {
      const from = opts.from;
      return transaction(this.pool, async (client) => {
        const gone = overwrite || expected === null
          ? await client.query("DELETE FROM decks WHERE owner_id = $1 AND slug = $2 RETURNING slug", [owner, from])
          : await client.query("DELETE FROM decks WHERE owner_id = $1 AND slug = $2 AND version = $3 RETURNING slug", [owner, from, expected]);
        if (!gone.rows.length && !overwrite) throw conflict.gone(from);
        const { rows } = await (overwrite ? upsert(client) : create(client));
        if (!rows[0]) throw conflict.taken(slug);
        return String(rows[0].version);
      });
    }
    if (overwrite) return String((await upsert(this.pool)).rows[0].version);
    if (expected === null) {
      const { rows } = await create(this.pool);
      if (!rows[0]) throw conflict.taken(slug);
      return String(rows[0].version);
    }
    const { rows } = await this.pool.query<{ version: string }>(
      `UPDATE decks SET data = $3::text::json, version = version + 1, updated_at = now()
       WHERE owner_id = $1 AND slug = $2 AND version = $4 RETURNING version`, [owner, slug, json, expected]);
    if (!rows[0]) throw conflict.changed(slug);
    return String(rows[0].version);
  }

  async delete(slug: string) {
    return (await this.pool.query("DELETE FROM decks WHERE owner_id = $1 AND slug = $2 RETURNING slug", [this.owner, slug])).rows.length > 0;
  }

  async getCover(name: string) {
    const { rows } = await this.pool.query<{ bytes: Buffer }>("SELECT bytes FROM deck_covers WHERE owner_id = $1 AND name = $2", [this.owner, name]);
    return rows[0] ? new Uint8Array(rows[0].bytes) : null;
  }

  async putCover(name: string, bytes: Uint8Array, type: string) {
    await this.pool.query(
      `INSERT INTO deck_covers (owner_id, name, type, bytes) VALUES ($1, $2, $3, $4)
       ON CONFLICT (owner_id, name) DO UPDATE SET type = excluded.type, bytes = excluded.bytes`,
      [this.owner, name, type, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)],
    );
  }

  async deleteCover(name: string) {
    await this.pool.query("DELETE FROM deck_covers WHERE owner_id = $1 AND name = $2", [this.owner, name]);
  }

  async covers() {
    const { rows } = await this.pool.query<{ name: string }>(`SELECT name FROM deck_covers WHERE owner_id = $1 ORDER BY name COLLATE "C"`, [this.owner]);
    return rows.map((r) => r.name);
  }

  async close() {
    if (this.ownsPool) await this.pool.end();
  }
}

// ---------------- admin (the hosted web app's server command line) ----------------

/** How many decks each owner has ('' = no owner). */
export async function deckCountsByOwner(pool: Pool): Promise<Map<string, number>> {
  const { rows } = await pool.query<{ owner_id: string; decks: string }>("SELECT owner_id, count(*) AS decks FROM decks GROUP BY owner_id");
  return new Map(rows.map((r) => [r.owner_id, Number(r.decks)]));
}

/** Deletes every deck and cover an owner has; returns the number of decks. */
export function deleteOwnerDecks(pool: Pool, owner: string): Promise<number> {
  return transaction(pool, async (client) => {
    const decks = (await client.query("DELETE FROM decks WHERE owner_id = $1", [owner])).rowCount ?? 0;
    await client.query("DELETE FROM deck_covers WHERE owner_id = $1", [owner]);
    return decks;
  });
}

/**
 * Gives every deck with no owner (and its covers) to an account. A deck whose slug the account already uses stays
 * unowned and is listed in `kept`, so nothing is overwritten.
 */
export function claimUnownedDecks(pool: Pool, owner: string): Promise<{ claimed: string[]; kept: string[] }> {
  if (!owner) throw new Error("claiming decks needs an account id");
  return transaction(pool, async (client) => {
    const claimed = await client.query<{ slug: string }>(
      `UPDATE decks SET owner_id = $1 WHERE owner_id = '' AND slug NOT IN (SELECT slug FROM decks WHERE owner_id = $1)
       RETURNING slug`, [owner]);
    await client.query(
      `UPDATE deck_covers SET owner_id = $1 WHERE owner_id = '' AND name NOT IN (SELECT name FROM deck_covers WHERE owner_id = $1)`, [owner]);
    const kept = await client.query<{ slug: string }>(`SELECT slug FROM decks WHERE owner_id = '' ORDER BY slug COLLATE "C"`);
    return { claimed: claimed.rows.map((r) => r.slug).sort(), kept: kept.rows.map((r) => r.slug) };
  });
}
