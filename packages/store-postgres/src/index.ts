/**
 * PostgreSQL deck store (see core's store.ts). Run deck-helper with
 *
 *   DECKHELPER_DATABASE_URL=postgres://deckhelper:secret@db.example.lan:5432/deckhelper
 *
 * and every front end (CLI, MCP server, web app, in-app agent) keeps decks here instead of in deck files, so several
 * sites (e.g. prod and dev) see the same decks. The tables are created on first connect:
 *
 *   decks        slug (primary key), data (the deck file's JSON, as written), version (bumped on every write)
 *   deck_covers  name (primary key), type (image MIME type), bytes (the uploaded image)
 *
 * `data` is `json`, not `jsonb`: it keeps the deck file's text, key order included, so `dh store export` writes back
 * the same files. Writes are versioned: a save from a deck loaded at an older version is refused (DeckConflict).
 */

import postgres from "postgres";
import { DeckConflict, redactUrl, type DeckFile, type DeckJson, type DeckStore, type PutOptions, type StoredDeck } from "@deck-helper/core";

/** Serializes schema setup when two sites start at once (CREATE TABLE IF NOT EXISTS can race). */
const SCHEMA_LOCK = 0x64656b68; // "dekh"

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS decks (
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
  );
`;

type Row = { slug: string; data: DeckJson; version: string };

export class PostgresStore implements DeckStore {
  readonly kind = "postgres";
  readonly location: string;
  private readonly sql: postgres.Sql;

  private constructor(sql: postgres.Sql, url: string) {
    this.sql = sql;
    this.location = redactUrl(url);
  }

  /** Connect and create the tables if they are missing. `max` caps the pool (default 5). */
  static async open(url: string, opts: { max?: number } = {}): Promise<PostgresStore> {
    const sql = postgres(url, {
      max: opts.max ?? 5,
      idle_timeout: 30,
      connect_timeout: 10,
      unref_sockets: true, // a CLI run can exit without close()
      onnotice: () => {}, // "relation already exists, skipping"
    });
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`;
        await tx.unsafe(SCHEMA);
      });
    } catch (e) {
      await sql.end({ timeout: 1 }).catch(() => {});
      throw new Error(`Could not open the deck database at ${redactUrl(url)}: ${(e as Error).message}`);
    }
    return new PostgresStore(sql, url);
  }

  async get(slug: string): Promise<StoredDeck | null> {
    const [row] = await this.sql<Row[]>`SELECT slug, data, version FROM decks WHERE slug = ${slug}`;
    return row ? { slug: row.slug, data: row.data, version: String(row.version) } : null;
  }

  async has(slug: string) {
    const [row] = await this.sql`SELECT 1 FROM decks WHERE slug = ${slug}`;
    return !!row;
  }

  // COLLATE "C" sorts by code point, like the file store's directory listing.
  async slugs() {
    return (await this.sql<{ slug: string }[]>`SELECT slug FROM decks ORDER BY slug COLLATE "C"`).map((r) => r.slug);
  }

  async all() {
    const rows = await this.sql<Row[]>`SELECT slug, data, version FROM decks ORDER BY slug COLLATE "C"`;
    return rows.map((r) => ({ slug: r.slug, data: r.data, version: String(r.version) }));
  }

  async put(slug: string, data: DeckFile, opts: PutOptions = {}): Promise<string> {
    // Sent as text and cast by the server (`::text::json`): with a bare `::json` the driver learns the parameter is
    // json and JSON-encodes the string a second time, storing a JSON string instead of the deck.
    const json = JSON.stringify(data, null, 2);
    const expected = opts.expected ?? null;
    const overwrite = !!opts.overwrite;
    const upsert = (q: postgres.Sql | postgres.TransactionSql) => q<{ version: string }[]>`
      INSERT INTO decks (slug, data) VALUES (${slug}, ${json}::text::json)
      ON CONFLICT (slug) DO UPDATE SET data = excluded.data, version = decks.version + 1, updated_at = now()
      RETURNING version`;
    const create = (q: postgres.Sql | postgres.TransactionSql) => q<{ version: string }[]>`
      INSERT INTO decks (slug, data) VALUES (${slug}, ${json}::text::json)
      ON CONFLICT (slug) DO NOTHING RETURNING version`;
    if (opts.from && opts.from !== slug) {
      const from = opts.from;
      return this.sql.begin(async (tx) => {
        const gone = overwrite || expected === null
          ? await tx`DELETE FROM decks WHERE slug = ${from} RETURNING slug`
          : await tx`DELETE FROM decks WHERE slug = ${from} AND version = ${expected} RETURNING slug`;
        if (!gone.length && !overwrite) throw new DeckConflict(`Deck '${from}' changed or was removed elsewhere; reload it and try again`);
        const [row] = await (overwrite ? upsert(tx) : create(tx));
        if (!row) throw new DeckConflict(`Deck '${slug}' was just created elsewhere; pick another name`);
        return String(row.version);
      });
    }
    if (overwrite) return String((await upsert(this.sql))[0].version);
    if (expected === null) {
      const [row] = await create(this.sql);
      if (!row) throw new DeckConflict(`Deck '${slug}' already exists (it was just created elsewhere); pick another name or reload`);
      return String(row.version);
    }
    const [row] = await this.sql<{ version: string }[]>`
      UPDATE decks SET data = ${json}::text::json, version = version + 1, updated_at = now()
      WHERE slug = ${slug} AND version = ${expected} RETURNING version`;
    if (!row) throw new DeckConflict(`Deck '${slug}' changed elsewhere since it was loaded (another site, the CLI or the agent); reload it and try again`);
    return String(row.version);
  }

  async delete(slug: string) {
    return (await this.sql`DELETE FROM decks WHERE slug = ${slug} RETURNING slug`).length > 0;
  }

  async getCover(name: string) {
    const [row] = await this.sql<{ bytes: Uint8Array }[]>`SELECT bytes FROM deck_covers WHERE name = ${name}`;
    return row ? new Uint8Array(row.bytes) : null;
  }

  async putCover(name: string, bytes: Uint8Array, type: string) {
    await this.sql`
      INSERT INTO deck_covers (name, type, bytes) VALUES (${name}, ${type}, ${bytes})
      ON CONFLICT (name) DO UPDATE SET type = excluded.type, bytes = excluded.bytes`;
  }

  async deleteCover(name: string) {
    await this.sql`DELETE FROM deck_covers WHERE name = ${name}`;
  }

  async covers() {
    return (await this.sql<{ name: string }[]>`SELECT name FROM deck_covers ORDER BY name COLLATE "C"`).map((r) => r.name);
  }

  async close() {
    await this.sql.end({ timeout: 5 });
  }
}
