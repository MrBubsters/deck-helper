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
 *   owned_decks        owner_id, slug (primary key together), data (the deck file's JSON, as written), version, updated_at
 *   owned_deck_covers  owner_id, name (primary key together), type (image MIME type), bytes, created_at
 *
 * `owner_id` is the account id of the hosted web app's user the deck belongs to, or '' for decks with no owner
 * (a database without accounts, or decks moved in before accounts existed: `dh-web users claim-decks` gives them
 * to an account). A PostgresStore is opened for one owner and every statement it runs is limited to that owner.
 * An account's store writes only while the account exists (see ACCOUNT_EXISTS), so a removed account's decks
 * can't come back through a request that was still running.
 *
 * The first release (PR #45) kept decks in `decks` and `deck_covers` and read them with no owner filter. The upgrade
 * moves them into the owned tables and leaves views that raise an error under the old names, so a site still running
 * that release fails loudly instead of showing, or deleting, every account's decks.
 *
 * `data` is `json`, not `jsonb`: it keeps the deck file's text, key order included, so exports write back the same
 * files. Writes are versioned: a save from a deck loaded at an older version is refused (DeckConflict).
 */

import pg from "pg";
import { DeckConflict, DeckStoreUnavailable, redactUrl, type DeckFile, type DeckJson, type DeckStore, type PutOptions, type StoredDeck } from "@deck-helper/core";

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
  // owners, added in place: existing decks and covers get '' (no owner). Never released alone: version 3 follows in
  // the same transaction and moves the rows out.
  `ALTER TABLE decks ADD COLUMN owner_id text NOT NULL DEFAULT '';
   ALTER TABLE decks DROP CONSTRAINT decks_pkey;
   ALTER TABLE decks ADD PRIMARY KEY (owner_id, slug);
   ALTER TABLE deck_covers ADD COLUMN owner_id text NOT NULL DEFAULT '';
   ALTER TABLE deck_covers DROP CONSTRAINT deck_covers_pkey;
   ALTER TABLE deck_covers ADD PRIMARY KEY (owner_id, name);`,
  // Owned decks get tables of their own. The old names become views that raise an error, so the first release (which
  // runs CREATE TABLE IF NOT EXISTS decks, then queries with no owner) can't read every account's decks, delete them
  // by slug, or start a fresh empty table: an existing view turns its CREATE into a no-op.
  `CREATE TABLE owned_decks (
     owner_id   text NOT NULL,
     slug       text NOT NULL,
     data       json NOT NULL,
     version    bigint NOT NULL DEFAULT 1,
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (owner_id, slug)
   );
   CREATE TABLE owned_deck_covers (
     owner_id   text NOT NULL,
     name       text NOT NULL,
     type       text NOT NULL,
     bytes      bytea NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (owner_id, name)
   );
   INSERT INTO owned_decks (owner_id, slug, data, version, updated_at) SELECT owner_id, slug, data, version, updated_at FROM decks;
   INSERT INTO owned_deck_covers (owner_id, name, type, bytes, created_at) SELECT owner_id, name, type, bytes, created_at FROM deck_covers;
   DROP TABLE decks;
   DROP TABLE deck_covers;
   CREATE FUNCTION deck_helper_retired_tables()
     RETURNS TABLE (slug text, data json, version bigint, updated_at timestamptz, name text, type text, bytes bytea, created_at timestamptz)
     LANGUAGE plpgsql VOLATILE AS $$
   BEGIN
     RAISE EXCEPTION 'this deck database has accounts now: update deck-helper on this site (docs/DATABASE.md, "Upgrading to accounts")';
   END $$;
   CREATE VIEW decks AS SELECT slug, data, version, updated_at FROM deck_helper_retired_tables();
   CREATE VIEW deck_covers AS SELECT name, type, bytes, created_at FROM deck_helper_retired_tables();`,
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

/**
 * Runs schema work that someone else's code issues (better-auth's migrations) under the same lock as migrateSchema,
 * so two sites starting at once against a fresh database don't both create the same tables. `fn` gets a stand-in
 * pool whose one connection holds the lock (a session lock, released afterwards): hand it to that code as its
 * database. Everything it runs goes through that connection.
 */
export async function withSchemaLock<T>(pool: Pool, fn: (lockedPool: Pool) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [SCHEMA_LOCK]);
    try {
      // the connection, lent out: release() is a no-op, so it stays with the lock until fn is done
      const lent = { query: (...args: unknown[]) => (client.query as (...a: unknown[]) => unknown)(...args), release: () => {} };
      const lockedPool = { connect: async () => lent, query: lent.query, end: async () => {}, on: () => lockedPool };
      return await fn(lockedPool as unknown as Pool);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [SCHEMA_LOCK]);
    }
  } finally {
    client.release();
  }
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
  removed: () => new DeckConflict("This account was removed, so its decks can't be saved"),
};

/**
 * The condition on every row an account's store inserts: the account ($1) still exists. FOR KEY SHARE holds its row
 * until the write commits, and removing an account locks that row FOR UPDATE first (removeAccount), so the two take
 * turns: a write that got there first is counted (and deleted with --delete-decks), and a later one inserts nothing.
 */
const ACCOUNT_EXISTS = `WHERE EXISTS (SELECT 1 FROM "user" WHERE id = $1 FOR KEY SHARE)`;

const NO_OWNER_GIVEN = "this database has accounts, so say whose decks to use: set DECKHELPER_OWNER=<your account's email>";

export class PostgresStore implements DeckStore {
  readonly kind = "postgres";
  readonly location: string;
  /** The account id whose decks this store holds; '' for decks with no owner. */
  readonly owner: string;
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  /** Opened with no owner by a front end without a login: valid only while the database has no accounts. */
  private readonly onlyWithoutAccounts: boolean;
  private userTableSeen = false;
  private accountsSeen = false;

  private constructor(pool: Pool, location: string, owner: string, ownsPool: boolean, onlyWithoutAccounts = false) {
    if (typeof owner !== "string") throw new Error("PostgresStore needs an owner ('' for no owner)");
    this.pool = pool;
    this.location = location;
    this.owner = owner;
    this.ownsPool = ownsPool;
    this.onlyWithoutAccounts = onlyWithoutAccounts;
  }

  /**
   * For a no-login store: refuses every call once the database has accounts, as open() does. A process opened
   * before the first account was added would otherwise keep reading, creating and editing unowned decks, which the
   * accounts never see. Checked on each call (one small query until accounts appear, then none: it stays refused).
   */
  private async allowed(): Promise<void> {
    if (!this.onlyWithoutAccounts) return;
    if (!this.accountsSeen) {
      this.userTableSeen ||= await hasUserTable(this.pool);
      this.accountsSeen = this.userTableSeen && (await this.pool.query(`SELECT 1 FROM "user" LIMIT 1`)).rows.length > 0;
    }
    if (this.accountsSeen) throw new DeckStoreUnavailable(NO_OWNER_GIVEN);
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
        throw new Error(NO_OWNER_GIVEN);
      }
      return new PostgresStore(pool, where, owner, true, !owner);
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
    await this.allowed();
    const { rows } = await this.pool.query<Row>("SELECT slug, data, version FROM owned_decks WHERE owner_id = $1 AND slug = $2", [this.owner, slug]);
    return rows[0] ? { slug: rows[0].slug, data: rows[0].data, version: String(rows[0].version) } : null;
  }

  async has(slug: string) {
    await this.allowed();
    return (await this.pool.query("SELECT 1 FROM owned_decks WHERE owner_id = $1 AND slug = $2", [this.owner, slug])).rows.length > 0;
  }

  // COLLATE "C" sorts by code point, like the file store's directory listing.
  async slugs() {
    await this.allowed();
    const { rows } = await this.pool.query<{ slug: string }>(`SELECT slug FROM owned_decks WHERE owner_id = $1 ORDER BY slug COLLATE "C"`, [this.owner]);
    return rows.map((r) => r.slug);
  }

  async all() {
    await this.allowed();
    const { rows } = await this.pool.query<Row>(`SELECT slug, data, version FROM owned_decks WHERE owner_id = $1 ORDER BY slug COLLATE "C"`, [this.owner]);
    return rows.map((r) => ({ slug: r.slug, data: r.data, version: String(r.version) }));
  }

  /** What an INSERT ... SELECT adds a row on: for an account, only while it exists; for no owner, always. */
  private get guard(): string {
    return this.owner ? ACCOUNT_EXISTS : "";
  }

  /** An insert that added nothing although no row was in the way: was the account removed meanwhile? */
  private async accountGone(db: Queryable): Promise<boolean> {
    return !!this.owner && !(await db.query(`SELECT 1 FROM "user" WHERE id = $1`, [this.owner])).rows.length;
  }

  async put(slug: string, data: DeckFile, opts: PutOptions = {}): Promise<string> {
    await this.allowed();
    // Sent as text and cast by the server, so the driver never encodes it a second time.
    const json = JSON.stringify(data, null, 2);
    const expected = opts.expected ?? null;
    const overwrite = !!opts.overwrite;
    const owner = this.owner;
    const upsert = (db: Queryable) => db.query<{ version: string }>(
      `INSERT INTO owned_decks (owner_id, slug, data) SELECT $1::text, $2::text, $3::text::json ${this.guard}
       ON CONFLICT (owner_id, slug) DO UPDATE SET data = excluded.data, version = owned_decks.version + 1, updated_at = now()
       RETURNING version`, [owner, slug, json]);
    const create = (db: Queryable) => db.query<{ version: string }>(
      `INSERT INTO owned_decks (owner_id, slug, data) SELECT $1::text, $2::text, $3::text::json ${this.guard}
       ON CONFLICT (owner_id, slug) DO NOTHING RETURNING version`, [owner, slug, json]);
    /** The version an insert returned; none means the slug was taken, or the account is gone. */
    const inserted = async (db: Queryable, rows: { version: string }[]) => {
      if (rows[0]) return String(rows[0].version);
      throw (await this.accountGone(db)) ? conflict.removed() : conflict.taken(slug);
    };

    if (opts.from && opts.from !== slug) {
      const from = opts.from;
      return transaction(this.pool, async (client) => {
        const gone = overwrite || expected === null
          ? await client.query("DELETE FROM owned_decks WHERE owner_id = $1 AND slug = $2 RETURNING slug", [owner, from])
          : await client.query("DELETE FROM owned_decks WHERE owner_id = $1 AND slug = $2 AND version = $3 RETURNING slug", [owner, from, expected]);
        if (!gone.rows.length && !overwrite) throw conflict.gone(from);
        return inserted(client, (await (overwrite ? upsert(client) : create(client))).rows);
      });
    }
    if (overwrite || expected === null) return inserted(this.pool, (await (overwrite ? upsert(this.pool) : create(this.pool))).rows);
    // an update never adds a row, so it needs no account check: a removed account's rows are gone already
    const { rows } = await this.pool.query<{ version: string }>(
      `UPDATE owned_decks SET data = $3::text::json, version = version + 1, updated_at = now()
       WHERE owner_id = $1 AND slug = $2 AND version = $4 RETURNING version`, [owner, slug, json, expected]);
    if (!rows[0]) throw conflict.changed(slug);
    return String(rows[0].version);
  }

  async delete(slug: string) {
    await this.allowed();
    return (await this.pool.query("DELETE FROM owned_decks WHERE owner_id = $1 AND slug = $2 RETURNING slug", [this.owner, slug])).rows.length > 0;
  }

  async getCover(name: string) {
    await this.allowed();
    const { rows } = await this.pool.query<{ bytes: Buffer }>("SELECT bytes FROM owned_deck_covers WHERE owner_id = $1 AND name = $2", [this.owner, name]);
    return rows[0] ? new Uint8Array(rows[0].bytes) : null;
  }

  async putCover(name: string, bytes: Uint8Array, type: string) {
    await this.allowed();
    const { rowCount } = await this.pool.query(
      `INSERT INTO owned_deck_covers (owner_id, name, type, bytes) SELECT $1::text, $2::text, $3::text, $4::bytea ${this.guard}
       ON CONFLICT (owner_id, name) DO UPDATE SET type = excluded.type, bytes = excluded.bytes`,
      [this.owner, name, type, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)],
    );
    if (!rowCount) throw conflict.removed(); // an upsert always touches a row unless the guard stopped it
  }

  /** Create-only: ON CONFLICT DO NOTHING, so of two copies writing one name at once exactly one gets it. */
  async createCover(name: string, bytes: Uint8Array, type: string) {
    await this.allowed();
    const { rowCount } = await this.pool.query(
      `INSERT INTO owned_deck_covers (owner_id, name, type, bytes) SELECT $1::text, $2::text, $3::text, $4::bytea ${this.guard}
       ON CONFLICT (owner_id, name) DO NOTHING`,
      [this.owner, name, type, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)],
    );
    if (rowCount) return true;
    if (await this.accountGone(this.pool)) throw conflict.removed();
    return false;
  }

  async deleteCover(name: string) {
    await this.allowed();
    await this.pool.query("DELETE FROM owned_deck_covers WHERE owner_id = $1 AND name = $2", [this.owner, name]);
  }

  async deleteCoverIfUnused(name: string) {
    await this.allowed();
    const { rowCount } = await this.pool.query(
      `DELETE FROM owned_deck_covers WHERE owner_id = $1 AND name = $2
       AND NOT EXISTS (SELECT 1 FROM owned_decks WHERE owner_id = $1 AND data->'cover'->>'upload' = $2)`,
      [this.owner, name],
    );
    return !!rowCount;
  }

  async covers() {
    await this.allowed();
    const { rows } = await this.pool.query<{ name: string }>(`SELECT name FROM owned_deck_covers WHERE owner_id = $1 ORDER BY name COLLATE "C"`, [this.owner]);
    return rows.map((r) => r.name);
  }

  async close() {
    if (this.ownsPool) await this.pool.end();
  }
}

// ---------------- admin (the hosted web app's server command line) ----------------

/** How many decks each owner has ('' = no owner). */
export async function deckCountsByOwner(pool: Pool): Promise<Map<string, number>> {
  const { rows } = await pool.query<{ owner_id: string; decks: string }>("SELECT owner_id, count(*) AS decks FROM owned_decks GROUP BY owner_id");
  return new Map(rows.map((r) => [r.owner_id, Number(r.decks)]));
}

/** Deletes every deck and cover an owner has; returns the number of decks. Run it inside a transaction. */
export async function deleteOwnerDecks(db: Queryable, owner: string): Promise<number> {
  const decks = (await db.query("DELETE FROM owned_decks WHERE owner_id = $1", [owner])).rowCount ?? 0;
  await db.query("DELETE FROM owned_deck_covers WHERE owner_id = $1", [owner]);
  return decks;
}

/** removeAccount refused: the account still has decks, and deleting them wasn't asked for. */
export class AccountHasDecks extends Error {
  override name = "AccountHasDecks";
  readonly decks: number;
  constructor(decks: number) {
    super(`the account has ${decks} decks`);
    this.decks = decks;
  }
}

/**
 * Removes an account (better-auth's user, its sessions and sign-in records) in one transaction with its decks.
 * Refused with AccountHasDecks while it has decks, unless `deleteDecks`. The account's row is locked first, so a
 * deck write that is running finishes and is counted, and one that comes later finds the account gone
 * (ACCOUNT_EXISTS): nothing is deleted without `deleteDecks`, and nothing is left without an owner.
 * Returns the number of decks deleted, or null when there is no such account.
 */
export function removeAccount(pool: Pool, id: string, opts: { deleteDecks?: boolean } = {}): Promise<number | null> {
  return transaction(pool, async (client) => {
    const account = (await client.query<{ email: string }>(`SELECT email FROM "user" WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!account) return null;
    const { rows } = await client.query<{ n: string }>("SELECT count(*) AS n FROM owned_decks WHERE owner_id = $1", [id]);
    const decks = Number(rows[0].n);
    if (decks && !opts.deleteDecks) throw new AccountHasDecks(decks);
    await deleteOwnerDecks(client, id);
    await client.query(`DELETE FROM "session" WHERE "userId" = $1`, [id]);
    await client.query(`DELETE FROM "account" WHERE "userId" = $1`, [id]);
    // Codes not yet used: better-auth keys them by email ("<type>-otp-<email>"), not by account, so a code sent
    // before the removal would otherwise log in to the account if the address is added again within 10 minutes.
    await client.query(`DELETE FROM "verification" WHERE identifier = ANY($1::text[])`, [
      OTP_TYPES.map((type) => `${type}-otp-${account.email.toLowerCase()}`),
    ]);
    await client.query(`DELETE FROM "user" WHERE id = $1`, [id]);
    return decks;
  });
}

/** The email-OTP code types better-auth keeps in "verification" (identifier `<type>-otp-<email>`). */
const OTP_TYPES = ["sign-in", "email-verification", "forget-password"];

/**
 * Gives the decks with no owner to an account, with the uploaded covers they use. A deck stays unowned (listed in
 * `kept`) when the account already has a deck with its slug, or a different cover image under its cover's name, so
 * nothing of the account's is overwritten. A cover a kept deck also uses is copied rather than moved, so the kept
 * deck keeps its image; covers no unowned deck uses stay where they are.
 */
export function claimUnownedDecks(pool: Pool, owner: string): Promise<{ claimed: string[]; kept: string[] }> {
  if (!owner) throw new Error("claiming decks needs an account id");
  return transaction(pool, async (client) => {
    // As every account write does (ACCOUNT_EXISTS): the account can't be removed while its claim runs, and a claim
    // for an account removed since the caller looked it up moves nothing.
    if (!(await client.query(`SELECT 1 FROM "user" WHERE id = $1 FOR KEY SHARE`, [owner])).rows.length)
      throw new Error("that account no longer exists; nothing was claimed");
    const coverOf = `data->'cover'->>'upload'`;
    const unowned = (await client.query<{ slug: string; cover: string | null }>(
      `SELECT slug, ${coverOf} AS cover FROM owned_decks WHERE owner_id = '' ORDER BY slug COLLATE "C" FOR UPDATE`)).rows;
    const mineSlugs = new Set((await client.query<{ slug: string }>("SELECT slug FROM owned_decks WHERE owner_id = $1", [owner])).rows.map((r) => r.slug));
    // a cover name the account has already, with other bytes than the unowned one (the same image can be shared)
    const clashing = new Set((await client.query<{ name: string }>(
      `SELECT mine.name FROM owned_deck_covers mine JOIN owned_deck_covers theirs ON theirs.name = mine.name AND theirs.owner_id = ''
       WHERE mine.owner_id = $1 AND mine.bytes IS DISTINCT FROM theirs.bytes`, [owner])).rows.map((r) => r.name));
    const claim = unowned.filter((d) => !mineSlugs.has(d.slug) && !(d.cover && clashing.has(d.cover)));
    const claimedSlugs = claim.map((d) => d.slug);
    const covers = [...new Set(claim.flatMap((d) => (d.cover ? [d.cover] : [])))];
    await client.query(`UPDATE owned_decks SET owner_id = $1 WHERE owner_id = '' AND slug = ANY($2::text[])`, [owner, claimedSlugs]);
    // copy the claimed decks' covers to the account, then drop the unowned copies that no unowned deck uses any more
    await client.query(
      `INSERT INTO owned_deck_covers (owner_id, name, type, bytes, created_at)
       SELECT $1, name, type, bytes, created_at FROM owned_deck_covers WHERE owner_id = '' AND name = ANY($2::text[])
       ON CONFLICT (owner_id, name) DO NOTHING`, [owner, covers]);
    await client.query(
      `DELETE FROM owned_deck_covers WHERE owner_id = '' AND name = ANY($1::text[])
       AND name NOT IN (SELECT ${coverOf} FROM owned_decks WHERE owner_id = '' AND ${coverOf} IS NOT NULL)`, [covers]);
    const claimedSet = new Set(claimedSlugs);
    return { claimed: [...claimedSlugs].sort(), kept: unowned.filter((d) => !claimedSet.has(d.slug)).map((d) => d.slug) };
  });
}
