/**
 * The PostgreSQL deck store against a real Postgres: PGlite (Postgres compiled to WASM) served over the wire protocol
 * by pglite-socket, so the `pg` driver talks to it exactly as it would to a server. PGlite is one backend session
 * that every connection shares, so each store here uses one connection and the tests run their steps in order.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Deck, DeckConflict, FileStore, closeDeckStore, copyStore, deckStore, paths, service as svc, type DeckFile } from "@deck-helper/core";
import { PostgresStore, claimUnownedDecks, createPool, deckCountsByOwner, deleteOwnerDecks, migrateDecks } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "../../core/test/fixtures/python-written.json");

/** A fresh PGlite database behind a wire-protocol server; stopped after the file. */
const stops: (() => Promise<void>)[] = [];
async function serve(): Promise<{ db: PGlite; url: string }> {
  const db = await PGlite.create();
  const port = 30000 + Math.floor(Math.random() * 20000);
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 8 });
  await server.start();
  stops.push(async () => {
    await server.stop();
    await db.close();
  });
  return { db, url: `postgres://postgres:s3cret@127.0.0.1:${port}/postgres` };
}

let db: PGlite, url: string;
before(async () => {
  ({ db, url } = await serve());
});
after(async () => {
  await closeDeckStore();
  for (const stop of stops) await stop();
});

const deck = (name: string, extra: Partial<DeckFile> = {}): DeckFile => ({ ...new Deck({ name }).toJSON(), ...extra });

describe("PostgresStore", () => {
  test("creates its tables, reads and writes decks, keeps the JSON text as written", async () => {
    await (await PostgresStore.open(url, { max: 1 })).close();
    const s = await PostgresStore.open(url, { max: 1 }); // tables already there: no error
    try {
      assert.equal(s.location.includes("s3cret"), false); // never shows the password
      assert.equal(await s.get("nope"), null);
      const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as DeckFile;
      assert.equal(await s.put("python-written", fixture), "1");
      const got = await s.get("python-written");
      assert.equal(JSON.stringify(got!.data, null, 2) + "\n", readFileSync(FIXTURE, "utf8")); // key order kept
      await s.put("Zeta", deck("Zeta"));
      await s.put("alpha", deck("alpha"));
      assert.deepEqual(await s.slugs(), ["Zeta", "alpha", "python-written"]); // code-point order, like the file store
      assert.deepEqual((await s.all()).map((d) => d.slug), ["Zeta", "alpha", "python-written"]);
      assert.equal(await s.has("alpha"), true);
      assert.equal(await s.delete("alpha"), true);
      assert.equal(await s.delete("alpha"), false);
      assert.equal(await s.has("alpha"), false);
    } finally {
      await s.close();
    }
  });

  test("versions: a save from a stale load is refused; unconditional writes and renames", async () => {
    const s = await PostgresStore.open(url, { max: 1 });
    try {
      const v1 = await s.put("ver", deck("Ver"));
      const v2 = await s.put("ver", deck("Ver", { notes: "site A" }), { expected: v1 });
      assert.notEqual(v2, v1);
      await assert.rejects(s.put("ver", deck("Ver", { notes: "site B" }), { expected: v1 }), DeckConflict);
      assert.equal((await s.get("ver"))!.data.notes, "site A"); // B's write changed nothing
      // no expected version creates: refused when the slug is taken (two sites creating the same deck)
      await assert.rejects(s.put("ver", deck("Ver", { notes: "other site" })), DeckConflict);
      assert.equal((await s.get("ver"))!.data.notes, "site A");
      await s.put("ver", deck("Ver", { notes: "forced" }), { overwrite: true }); // re-import with force
      const cur = (await s.get("ver"))!;
      assert.equal(cur.data.notes, "forced");

      // rename: the old slug goes in the same step
      const moved = await s.put("ver-2", deck("Ver 2"), { expected: cur.version, from: "ver" });
      assert.equal(await s.has("ver"), false);
      assert.equal((await s.get("ver-2"))!.version, moved);
      // a rename onto a taken slug, or from a stale version, rolls back whole
      await s.put("taken", deck("Taken"));
      await assert.rejects(s.put("taken", deck("Ver 3"), { expected: moved, from: "ver-2" }), DeckConflict);
      assert.equal((await s.get("ver-2"))!.data.name, "Ver 2");
      assert.equal((await s.get("taken"))!.data.name, "Taken");
      await assert.rejects(s.put("ver-3", deck("Ver 3"), { expected: "999", from: "ver-2" }), DeckConflict);
      assert.equal(await s.has("ver-2"), true);
      assert.equal(await s.has("ver-3"), false);
      // saving a deck that was deleted elsewhere is a conflict too, not a silent re-create
      await s.delete("taken");
      await assert.rejects(s.put("taken", deck("Taken"), { expected: "1" }), DeckConflict);
    } finally {
      await s.close();
    }
  });

  test("cover images", async () => {
    const s = await PostgresStore.open(url, { max: 1 });
    try {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
      await s.putCover("x-1234.png", png, "image/png");
      assert.deepEqual(await s.getCover("x-1234.png"), png);
      assert.deepEqual(await s.covers(), ["x-1234.png"]);
      await s.deleteCover("x-1234.png");
      assert.equal(await s.getCover("x-1234.png"), null);
    } finally {
      await s.close();
    }
  });
});

describe("owners", () => {
  /** A database with the hosted web app's accounts (better-auth's "user" table, as far as the store reads it). */
  async function withAccounts() {
    const served = await serve();
    await served.db.exec(`CREATE TABLE "user" (id text PRIMARY KEY, email text NOT NULL UNIQUE);
      INSERT INTO "user" VALUES ('u-alice', 'alice@example.com'), ('u-bob', 'bob@example.com');`);
    const pool = createPool(served.url, { max: 1 });
    await migrateDecks(pool); // as the web app does before forPool
    await pool.end();
    return served.url;
  }

  test("each account sees only its own decks and covers; the same slug can be both's", async () => {
    const url = await withAccounts();
    const pool = createPool(url, { max: 1 });
    const alice = PostgresStore.forPool(pool, "u-alice"), bob = PostgresStore.forPool(pool, "u-bob");
    try {
      await alice.put("secret-combo", deck("Secret Combo", { notes: "alice's plan" }));
      await alice.putCover("secret-combo-abcd.png", new Uint8Array([1, 2, 3]), "image/png");
      assert.deepEqual([await bob.slugs(), await bob.all(), await bob.covers()], [[], [], []]);
      assert.equal(await bob.get("secret-combo"), null);
      assert.equal(await bob.has("secret-combo"), false);
      assert.equal(await bob.getCover("secret-combo-abcd.png"), null);
      assert.equal(await bob.delete("secret-combo"), false);
      await bob.deleteCover("secret-combo-abcd.png");
      await assert.rejects(bob.put("secret-combo", deck("x"), { expected: "1" }), DeckConflict, "no update of alice's row");
      await assert.rejects(bob.put("mine", deck("x"), { from: "secret-combo", expected: "1" }), DeckConflict, "no rename of alice's row");

      await bob.put("secret-combo", deck("Secret Combo", { notes: "bob's plan" }));
      assert.equal((await alice.get("secret-combo"))!.data.notes, "alice's plan");
      assert.equal((await bob.get("secret-combo"))!.data.notes, "bob's plan");
      await bob.delete("secret-combo");
      assert.equal((await alice.get("secret-combo"))!.data.notes, "alice's plan");
      assert.deepEqual(await alice.getCover("secret-combo-abcd.png"), new Uint8Array([1, 2, 3]));

      await bob.put("one", deck("One"));
      await bob.put("two", deck("Two"));
      assert.deepEqual(Object.fromEntries(await deckCountsByOwner(pool)), { "u-alice": 1, "u-bob": 2 });
      assert.equal(await deleteOwnerDecks(pool, "u-bob"), 2);
      assert.deepEqual(await bob.slugs(), []);
      assert.deepEqual(await alice.slugs(), ["secret-combo"]);
    } finally {
      await pool.end();
    }
  });

  test("open: by account email; without one, refused once accounts exist", async () => {
    const url = await withAccounts();
    await assert.rejects(PostgresStore.open(url, { max: 1 }), /set DECKHELPER_OWNER/);
    await assert.rejects(PostgresStore.open(url, { ownerEmail: "nobody@example.com", max: 1 }), /isn't an account/);
    const s = await PostgresStore.open(url, { ownerEmail: " Alice@Example.com ", max: 1 });
    try {
      assert.equal(s.owner, "u-alice");
      await s.put("mine", deck("Mine"));
    } finally {
      await s.close();
    }
    const pool = createPool(url, { max: 1 });
    try {
      assert.deepEqual(await PostgresStore.forPool(pool, "u-alice").slugs(), ["mine"]);
    } finally {
      await pool.end();
    }
  });

  test("claim: unowned decks and covers go to an account; a slug it already has stays unowned", async () => {
    const url = await withAccounts();
    const pool = createPool(url, { max: 1 });
    try {
      const unowned = PostgresStore.forPool(pool, ""), alice = PostgresStore.forPool(pool, "u-alice");
      await unowned.put("krenko", deck("Krenko"));
      await unowned.put("atraxa", deck("Atraxa", { notes: "old" }));
      await unowned.putCover("krenko-1.png", new Uint8Array([9]), "image/png");
      await alice.put("atraxa", deck("Atraxa", { notes: "alice's" }));
      assert.deepEqual(await claimUnownedDecks(pool, "u-alice"), { claimed: ["krenko"], kept: ["atraxa"] });
      assert.deepEqual(await alice.slugs(), ["atraxa", "krenko"]);
      assert.equal((await alice.get("atraxa"))!.data.notes, "alice's");
      assert.deepEqual(await alice.getCover("krenko-1.png"), new Uint8Array([9]));
      assert.deepEqual(await unowned.slugs(), ["atraxa"]);
      assert.throws(() => claimUnownedDecks(pool, ""), /account id/);
    } finally {
      await pool.end();
    }
  });
});

describe("schema", () => {
  test("upgrades the first release's tables (no owners) in place; a newer schema is refused", async () => {
    const { db: old, url } = await serve();
    // as PR #45 left a database: no meta table, slug-only keys
    await old.exec(`CREATE TABLE decks (slug text PRIMARY KEY, data json NOT NULL, version bigint NOT NULL DEFAULT 1,
                      updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE deck_covers (name text PRIMARY KEY, type text NOT NULL, bytes bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO decks (slug, data, version) VALUES ('kept', '{"name": "Kept", "notes": "from before"}', 7);
      INSERT INTO deck_covers (name, type, bytes) VALUES ('kept-1.png', 'image/png', '\\x0102');`);
    const s = await PostgresStore.open(url, { max: 1 });
    try {
      assert.equal(s.owner, "");
      const kept = (await s.get("kept"))!;
      assert.deepEqual([kept.data.notes, kept.version], ["from before", "7"]);
      assert.deepEqual(await s.getCover("kept-1.png"), new Uint8Array([1, 2]));
    } finally {
      await s.close();
    }
    await (await PostgresStore.open(url, { max: 1 })).close(); // opening again is harmless
    assert.equal((await old.query<{ value: string }>("SELECT value FROM deck_helper_meta WHERE key = 'deck_schema'")).rows[0].value, "2");
    await old.exec("UPDATE deck_helper_meta SET value = '99' WHERE key = 'deck_schema'");
    await assert.rejects(PostgresStore.open(url, { max: 1 }), /version 99.*update it/);
  });
});

describe("deck-helper on a shared database", () => {
  before(async () => {
    await db.exec("TRUNCATE decks, deck_covers"); // start from an empty database, not the store tests' leftovers
    const root = mkdtempSync(join(tmpdir(), "dh-pg-test-"));
    process.env.DECKHELPER_DECKS_DIR = join(root, "decks");
    process.env.DECKHELPER_CACHE_DIR = join(root, "cache");
    process.env.DECKHELPER_DATABASE_URL = url;
  });
  after(() => {
    process.env.DECKHELPER_DATABASE_URL = "";
  });

  test("every operation goes to the database, and two sites can't overwrite each other's edits", async () => {
    assert.equal((await deckStore()).kind, "postgres");
    assert.equal(paths().deck_store, "postgres");
    assert.equal(paths().database?.includes("s3cret"), false);

    const r = await svc.importText("Commander\n1 Krenko, Mob Boss\n\nDeck\n1 Skullclamp #Draw\n10 Mountain\n", "Shared Deck");
    assert.equal(r.slug, "shared-deck");
    assert.equal((await svc.getDeck("shared")).card_count, 12); // partial slugs work too

    // prod and dev both open the deck; prod saves first, dev's save from the older copy is refused
    const prod = await Deck.load("shared-deck"), dev = await Deck.load("shared-deck");
    prod.notes = "edited on prod";
    await prod.save();
    dev.notes = "edited on dev";
    await assert.rejects(dev.save(), DeckConflict);
    assert.equal((await svc.getDeck("shared-deck")).notes, "edited on prod");
    // a fresh load (what every service call does) applies cleanly on top
    await svc.setNotes("shared-deck", "and dev", true);
    assert.equal((await svc.getDeck("shared-deck")).notes, "edited on prod\nand dev");

    // rename, covers, duplicate, delete
    assert.equal((await svc.renameDeck("shared-deck", "Goblins")).slug, "goblins");
    assert.equal(await (await deckStore()).has("shared-deck"), false);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const { cover } = await svc.uploadCover("goblins", png, "image/png");
    assert.deepEqual((await svc.coverFile("goblins"))?.bytes, png);
    const copy = await svc.duplicateDeck("goblins");
    assert.deepEqual((await svc.coverFile(copy.slug))?.bytes, png);
    await svc.deleteDeck("goblins");
    assert.equal(await (await deckStore()).getCover((cover as { upload: string }).upload), null);
    assert.deepEqual((await svc.coverFile(copy.slug))?.bytes, png); // the copy has its own image
    assert.deepEqual((await svc.listDecks()).map((d) => d.slug), [copy.slug]);
  });

  test("migrate deck files into the database and export them back unchanged", async () => {
    const files = new FileStore(mkdtempSync(join(tmpdir(), "dh-pg-files-")));
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as DeckFile;
    await files.put("python-written", { ...fixture, cover: { upload: "python-written-0a0b0c0d.png" } });
    await files.putCover("python-written-0a0b0c0d.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const pg = await deckStore();
    const r = await copyStore(files, pg);
    assert.deepEqual([r.copied, r.skipped, r.covers], [["python-written"], [], 1]);
    assert.deepEqual((await copyStore(files, pg)).skipped, ["python-written"]); // a second run changes nothing
    const back = new FileStore(mkdtempSync(join(tmpdir(), "dh-pg-export-")));
    await copyStore(pg, back);
    assert.equal(readFileSync(join(back.dir, "python-written.json"), "utf8"), readFileSync(join(files.dir, "python-written.json"), "utf8"));
    assert.deepEqual(await back.getCover("python-written-0a0b0c0d.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });
});
