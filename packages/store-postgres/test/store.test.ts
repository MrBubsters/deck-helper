/**
 * The PostgreSQL deck store against a real Postgres: PGlite (Postgres compiled to WASM) served over the wire protocol
 * by pglite-socket, so the `postgres` driver talks to it exactly as it would to a server. PGlite is one backend
 * session and the socket server queues a second connection until the first closes, so each store here uses one
 * connection, is closed before the next opens, and the tests run their steps in order.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Deck, DeckConflict, FileStore, closeDeckStore, copyStore, deckStore, paths, service as svc, type DeckFile } from "@deck-helper/core";
import { PostgresStore } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "../../core/test/fixtures/python-written.json");

let db: PGlite, server: PGLiteSocketServer, url: string;
before(async () => {
  db = await PGlite.create();
  const port = 30000 + Math.floor(Math.random() * 20000);
  server = new PGLiteSocketServer({ db, port, host: "127.0.0.1" });
  await server.start();
  url = `postgres://postgres:s3cret@127.0.0.1:${port}/postgres`;
});
after(async () => {
  await closeDeckStore();
  await server.stop();
  await db.close();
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
