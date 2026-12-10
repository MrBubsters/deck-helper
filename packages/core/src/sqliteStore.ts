/**
 * Decks in a SQLite database (node:sqlite, no dependencies), for a hosted server with several users.
 *
 * A SqliteDeckStore is made for one owner (a signed-in user's id), and every statement it runs is limited to
 * `owner_id = <that id>`. Nothing it offers can list, read, change or delete another owner's decks or covers.
 * Slugs are unique per owner, so two people can each have a "krenko-goblins".
 *
 * Each deck is stored as the same JSON a deck file holds (Deck.toJSON()), so the deck model, its history and
 * its blocks work the same in both stores.
 *
 * The tables live alongside better-auth's in the same database file. Their schema version is kept in
 * deck_helper_meta rather than PRAGMA user_version, so the two sets of migrations can't collide.
 */

import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Deck, DeckNotFound, byCodepoint, slugify, type DeckJson } from "./deck.ts";
import { listingOf, type DeckListing, type DeckStore } from "./store.ts";

const SCHEMA_VERSION = 1;

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE deck (
      owner_id   TEXT NOT NULL,
      slug       TEXT NOT NULL,
      name       TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner_id, slug)
    );
    CREATE TABLE deck_cover (
      owner_id TEXT NOT NULL,
      file     TEXT NOT NULL,
      bytes    BLOB NOT NULL,
      PRIMARY KEY (owner_id, file)
    );
  `,
};

/**
 * Opens (and creates or upgrades) the deck tables in a database file. A new file is created readable by its owner
 * only (0600), whatever the umask: it holds every user's decks and login sessions. SQLite gives its -wal and -shm
 * files the same permissions.
 */
export function openDeckDatabase(path: string): DatabaseSync {
  if (path !== ":memory:" && !existsSync(path)) {
    try {
      writeFileSync(path, "", { mode: 0o600, flag: "wx" }); // an empty file is a valid new database
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const db = new DatabaseSync(path, { timeout: 30_000 });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA foreign_keys=ON");
  migrateDeckTables(db);
  return db;
}

export function migrateDeckTables(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS deck_helper_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const row = db.prepare("SELECT value FROM deck_helper_meta WHERE key = 'deck_schema'").get() as { value: string } | undefined;
  const current = row ? Number(row.value) : 0;
  if (current > SCHEMA_VERSION) throw new Error(`The deck tables are version ${current}, newer than this deck-helper (${SCHEMA_VERSION}). Update deck-helper.`);
  for (let version = current + 1; version <= SCHEMA_VERSION; version++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[version]);
      db.prepare("INSERT OR REPLACE INTO deck_helper_meta (key, value) VALUES ('deck_schema', ?)").run(String(version));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

const timestamp = () => new Date().toISOString();

export class SqliteDeckStore implements DeckStore {
  readonly ownerId: string;
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync, ownerId: string) {
    if (typeof ownerId !== "string" || !ownerId) throw new Error("SqliteDeckStore needs an owner id");
    this.db = db;
    this.ownerId = ownerId;
  }

  list(): DeckListing[] {
    const rows = this.db.prepare("SELECT slug, data FROM deck WHERE owner_id = ?").all(this.ownerId) as { slug: string; data: string }[];
    return rows.sort((a, b) => byCodepoint(a.slug, b.slug)).map((row) => listingOf(row.slug, JSON.parse(row.data) as DeckJson));
  }

  /** By slug, or by a part of a slug that matches exactly one of this owner's decks. */
  load(ref: string): Deck {
    const wanted = slugify(ref);
    const exact = this.db.prepare("SELECT slug, data FROM deck WHERE owner_id = ? AND slug = ?").get(this.ownerId, wanted) as
      | { slug: string; data: string }
      | undefined;
    if (exact) return new Deck({ ...(JSON.parse(exact.data) as DeckJson), slug: exact.slug });
    // instr() rather than LIKE, so "_" and "%" in a ref are plain characters
    const matches = (this.db.prepare("SELECT slug FROM deck WHERE owner_id = ? AND instr(slug, ?) > 0").all(this.ownerId, wanted) as { slug: string }[])
      .map((row) => row.slug)
      .sort(byCodepoint);
    if (matches.length > 1) throw new DeckNotFound(`'${ref}' is ambiguous: ${matches.join(", ")}`);
    if (matches.length === 1) return this.load(matches[0]);
    throw new DeckNotFound(`No deck '${ref}'`);
  }

  exists(slug: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM deck WHERE owner_id = ? AND slug = ?").get(this.ownerId, slug);
  }

  save(deck: Deck): string {
    if (!deck.slug) throw new Error("A deck needs a slug to be saved");
    const now = timestamp();
    this.db
      .prepare(
        `INSERT INTO deck (owner_id, slug, name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_id, slug) DO UPDATE SET name = excluded.name, data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(this.ownerId, deck.slug, deck.name, JSON.stringify(deck.toJSON()), now, now);
    return `database:${deck.slug}`;
  }

  delete(slug: string): void {
    this.db.prepare("DELETE FROM deck WHERE owner_id = ? AND slug = ?").run(this.ownerId, slug);
  }

  readCover(file: string): Uint8Array<ArrayBuffer> | null {
    const row = this.db.prepare("SELECT bytes FROM deck_cover WHERE owner_id = ? AND file = ?").get(this.ownerId, file) as
      | { bytes: Uint8Array }
      | undefined;
    return row ? new Uint8Array(row.bytes) : null;
  }

  writeCover(file: string, bytes: Uint8Array): void {
    this.db.prepare("INSERT OR REPLACE INTO deck_cover (owner_id, file, bytes) VALUES (?, ?, ?)").run(this.ownerId, file, bytes);
  }

  deleteCover(file: string): void {
    this.db.prepare("DELETE FROM deck_cover WHERE owner_id = ? AND file = ?").run(this.ownerId, file);
  }

  copyCover(from: string, to: string): boolean {
    const result = this.db
      .prepare("INSERT OR REPLACE INTO deck_cover (owner_id, file, bytes) SELECT owner_id, ?, bytes FROM deck_cover WHERE owner_id = ? AND file = ?")
      .run(to, this.ownerId, from);
    return Number(result.changes) > 0;
  }
}

// ---------------- admin helpers (server command line) ----------------

/** Number of decks per owner id. */
export function deckCountsByOwner(db: DatabaseSync): Map<string, number> {
  const rows = db.prepare("SELECT owner_id, count(*) AS decks FROM deck GROUP BY owner_id").all() as { owner_id: string; decks: number }[];
  return new Map(rows.map((row) => [row.owner_id, Number(row.decks)]));
}

/** Deletes every deck and cover an owner has. Returns how many decks went. */
export function deleteOwnerDecks(db: DatabaseSync, ownerId: string): number {
  db.exec("BEGIN");
  try {
    const decks = Number(db.prepare("DELETE FROM deck WHERE owner_id = ?").run(ownerId).changes);
    db.prepare("DELETE FROM deck_cover WHERE owner_id = ?").run(ownerId);
    db.exec("COMMIT");
    return decks;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
