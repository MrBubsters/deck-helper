import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Deck, DeckNotFound, FileDeckStore, NoDeckStore, currentStore, service, setDefaultStore, withStore } from "../src/index.ts";
import { SqliteDeckStore, deckCountsByOwner, deleteOwnerDecks, migrateDeckTables, openDeckDatabase } from "../src/sqliteStore.ts";
import { transferDecks } from "../src/store.ts";
import { isolate } from "./helpers.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 4]);

let db: DatabaseSync;
let alice: SqliteDeckStore;
let bob: SqliteDeckStore;

beforeEach(() => {
  isolate();
  db = openDeckDatabase(join(mkdtempSync(join(tmpdir(), "dh-store-test-")), "deck-helper.db"));
  alice = new SqliteDeckStore(db, "user-alice");
  bob = new SqliteDeckStore(db, "user-bob");
});
afterEach(() => {
  setDefaultStore(new FileDeckStore());
  db.close();
});

const deck = (name: string, extra: Record<string, unknown> = {}) => new Deck({ name, boards: { mainboard: { "Sol Ring": 1 } }, ...extra });

describe("SqliteDeckStore", () => {
  test("saves, lists, loads by slug or unique part, and deletes", () => {
    alice.save(deck("Krenko Goblins", { notes: "go wide" }));
    alice.save(deck("Atraxa Counters"));
    assert.deepEqual(alice.list().map((d) => d.slug), ["atraxa-counters", "krenko-goblins"]);
    assert.equal(alice.list()[1].cards, 1);
    assert.equal(alice.load("krenko-goblins").notes, "go wide");
    assert.equal(alice.load("Krenko").name, "Krenko Goblins");
    assert.equal(alice.exists("krenko-goblins"), true);
    alice.save(deck("Krenko Elves"));
    assert.throws(() => alice.load("krenko"), /ambiguous/);
    alice.delete("krenko-goblins");
    assert.equal(alice.exists("krenko-goblins"), false);
    assert.throws(() => alice.load("krenko-goblins"), DeckNotFound);
  });

  test("saving again updates in place and keeps the history", () => {
    const d = deck("Mono Red");
    d.log("create", [], "all", "first");
    alice.save(d);
    const loaded = alice.load("mono-red");
    loaded.add(["Lightning Bolt"], "mainboard", 1, "burn");
    alice.save(loaded);
    const again = alice.load("mono-red");
    assert.equal(again.boards.mainboard["Lightning Bolt"], 1);
    assert.deepEqual(again.history.map((h) => h.action), ["create", "add"]);
    assert.equal(alice.list().length, 1);
  });

  test("characters that mean something to SQL are plain text in a ref", () => {
    alice.save(deck("Plain"));
    for (const ref of ["%", "_", "' OR 1=1 --", "pl%n"]) assert.throws(() => alice.load(ref), DeckNotFound, ref);
  });

  test("needs an owner", () => {
    assert.throws(() => new SqliteDeckStore(db, ""), /owner/);
  });
});

describe("owners can't reach each other's decks", () => {
  beforeEach(() => {
    alice.save(deck("Secret Combo", { notes: "alice's plan" }));
    alice.writeCover("secret-combo-abcd.png", PNG);
  });

  test("not in lists, loads, partial matches or exists", () => {
    assert.deepEqual(bob.list(), []);
    assert.throws(() => bob.load("secret-combo"), DeckNotFound);
    assert.throws(() => bob.load("secret"), DeckNotFound);
    assert.equal(bob.exists("secret-combo"), false);
  });

  test("the same slug can belong to both, separately", () => {
    bob.save(deck("Secret Combo", { notes: "bob's plan" }));
    assert.equal(alice.load("secret-combo").notes, "alice's plan");
    assert.equal(bob.load("secret-combo").notes, "bob's plan");
    bob.delete("secret-combo");
    assert.equal(alice.load("secret-combo").notes, "alice's plan", "bob's delete leaves alice's deck");
  });

  test("covers: no reading, copying or deleting someone else's", () => {
    assert.equal(bob.readCover("secret-combo-abcd.png"), null);
    assert.equal(bob.copyCover("secret-combo-abcd.png", "stolen.png"), false);
    assert.equal(bob.readCover("stolen.png"), null);
    bob.deleteCover("secret-combo-abcd.png");
    assert.deepEqual(alice.readCover("secret-combo-abcd.png"), PNG);
  });

  test("admin helpers count and delete per owner", () => {
    bob.save(deck("Bob One"));
    bob.save(deck("Bob Two"));
    assert.deepEqual(Object.fromEntries(deckCountsByOwner(db)), { "user-alice": 1, "user-bob": 2 });
    assert.equal(deleteOwnerDecks(db, "user-bob"), 2);
    assert.deepEqual(bob.list(), []);
    assert.equal(alice.list().length, 1);
    assert.deepEqual(alice.readCover("secret-combo-abcd.png"), PNG);
  });
});

describe("service functions run against the current store", () => {
  test("create, import, rename, duplicate with cover, delete: all inside one user's store", async () => {
    await withStore(alice, async () => {
      await service.createDeck("Fresh Deck", { notes: "plan" });
      service.importText("Deck\n1 Mountain\n", "Imported");
      service.uploadCover("fresh-deck", PNG, "image/png");
      const renamed = service.renameDeck("fresh-deck", "Renamed Deck");
      assert.equal(renamed.slug, "renamed-deck");
      const copy = service.duplicateDeck("renamed-deck");
      assert.equal(service.coverFile(copy.slug)?.bytes.length, PNG.length, "the copy has its own cover");
      service.deleteDeck("renamed-deck");
      assert.equal(service.coverFile(copy.slug)?.bytes.length, PNG.length, "deleting the original keeps the copy's cover");
    });
    assert.deepEqual(alice.list().map((d) => d.slug), ["imported", "renamed-deck-copy"]);
    assert.deepEqual(bob.list(), [], "nothing leaked into another owner");
    assert.deepEqual(new FileDeckStore().list(), [], "nothing was written to the file store");
  });

  test("the store follows async work, and parallel requests keep their own", async () => {
    const seen = await Promise.all([
      withStore(alice, async () => { await sleep(20); return currentStore(); }),
      withStore(bob, async () => { await sleep(5); return currentStore(); }),
    ]);
    assert.equal(seen[0], alice);
    assert.equal(seen[1], bob);
  });

  test("with no default store, deck code outside withStore fails instead of guessing", async () => {
    setDefaultStore(null);
    assert.throws(() => currentStore(), NoDeckStore);
    assert.throws(() => Deck.listAll(), NoDeckStore);
    await assert.rejects(service.listDecks(), NoDeckStore);
    assert.equal(withStore(alice, () => Deck.listAll().length), 0);
  });
});

describe("FileDeckStore", () => {
  test("by default loads a deck from a .json path (the CLI); with filePaths off, only by slug (the web server)", () => {
    const outside = join(mkdtempSync(join(tmpdir(), "dh-outside-")), "secret.json");
    new FileDeckStore(join(outside, "..")).save(deck("Secret"));
    const path = join(outside, "..", "secret.json");
    assert.equal(new FileDeckStore().load(path).name, "Secret");
    const web = new FileDeckStore(undefined, { filePaths: false });
    assert.throws(() => web.load(path), DeckNotFound);
    assert.throws(() => web.load("../../etc/passwd.json"), DeckNotFound);
    web.save(deck("Mine"));
    assert.equal(web.load("mine").name, "Mine");
  });
});

describe("recommend text filter", () => {
  test("unsupported or hostile patterns are a 400, before any network call", async () => {
    for (const text of ["(.*.*){6}#", "[a-z]+"])
      await assert.rejects(service.recommendCards({ colors: "B", text }), (e: Error) => e.name === "BadRequest" && /a\|b/.test(e.message), text);
  });
});

describe("transferDecks", () => {
  test("files into a user's database decks, with covers; a second run skips them", () => {
    const files = new FileDeckStore();
    const withCover = deck("Covered", { cover: { upload: "covered-1234.png" } });
    files.save(withCover);
    files.writeCover("covered-1234.png", PNG);
    files.save(deck("Lost Cover", { cover: { upload: "gone-9999.png" } }));
    files.save(deck("Plain Deck", { history: [{ at: "2026-01-01T00:00:00", action: "create", cards: [], board: "all", reason: "" }] }));

    const first = transferDecks(files, alice);
    assert.deepEqual(first, { copied: ["covered", "lost-cover", "plain-deck"], skipped: [], failed: [] });
    assert.deepEqual(alice.readCover("covered-1234.png"), PNG);
    assert.equal(alice.load("lost-cover").cover, null, "a missing image falls back to the default cover");
    assert.equal(alice.load("plain-deck").history.length, 1);
    assert.deepEqual(bob.list(), []);

    assert.deepEqual(transferDecks(files, alice), { copied: [], skipped: ["covered", "lost-cover", "plain-deck"], failed: [] });
  });

  test("a user's decks back out to files", () => {
    alice.save(deck("Round Trip", { notes: "kept" }));
    const out = new FileDeckStore(mkdtempSync(join(tmpdir(), "dh-export-")));
    assert.deepEqual(transferDecks(alice, out).copied, ["round-trip"]);
    assert.equal(out.load("round-trip").notes, "kept");
  });
});

describe("schema", () => {
  test("opening twice is harmless; a newer schema is refused", () => {
    migrateDeckTables(db);
    assert.equal((db.prepare("SELECT value FROM deck_helper_meta WHERE key = 'deck_schema'").get() as { value: string }).value, "1");
    db.prepare("UPDATE deck_helper_meta SET value = '99' WHERE key = 'deck_schema'").run();
    assert.throws(() => migrateDeckTables(db), /newer than this deck-helper/);
  });
});
