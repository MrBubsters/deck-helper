/**
 * Which deck store deck code uses: a request's own (withStore), the process default, or none at all (a hosted server
 * fails closed outside a signed-in request). Two FileStores stand in for two users here; the PostgreSQL store's own
 * per-owner tests are in packages/store-postgres.
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Deck, DeckNotFound, FileStore, NoDeckStore, copyStore, deckStore, service, setDefaultStore, withStore } from "../src/index.ts";
import { isolate } from "./helpers.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 4]);

let defaultDir: string;
let alice: FileStore;
let bob: FileStore;
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

beforeEach(() => {
  defaultDir = isolate().decks;
  alice = new FileStore(temp("dh-alice-"));
  bob = new FileStore(temp("dh-bob-"));
});
afterEach(() => {
  setDefaultStore(undefined);
  Deck.filePaths = false;
});

const deck = (name: string, extra: Record<string, unknown> = {}) => new Deck({ name, boards: { mainboard: { "Sol Ring": 1 } }, ...extra });

describe("service functions run against the request's store", () => {
  test("create, import, rename, duplicate with cover, delete: all inside one user's store", async () => {
    await withStore(alice, async () => {
      await service.createDeck("Fresh Deck", { notes: "plan" });
      await service.importText("Deck\n1 Mountain\n", "Imported");
      await service.uploadCover("fresh-deck", PNG, "image/png");
      const renamed = await service.renameDeck("fresh-deck", "Renamed Deck");
      assert.equal(renamed.slug, "renamed-deck");
      const copy = await service.duplicateDeck("renamed-deck");
      assert.equal((await service.coverFile(copy.slug))?.bytes.length, PNG.length, "the copy has its own cover");
      await service.deleteDeck("renamed-deck");
      assert.equal((await service.coverFile(copy.slug))?.bytes.length, PNG.length, "deleting the original keeps the copy's cover");
    });
    assert.deepEqual(await alice.slugs(), ["imported", "renamed-deck-copy"]);
    assert.deepEqual(await bob.slugs(), [], "nothing leaked into another user's store");
    assert.deepEqual(await new FileStore(defaultDir).slugs(), [], "nothing was written to the default store");
  });

  test("one user's decks are not found from another's store, by slug or unique part", async () => {
    await alice.put("secret-combo", deck("Secret Combo", { notes: "alice's plan" }).toJSON());
    await withStore(bob, async () => {
      await assert.rejects(Deck.load("secret-combo"), DeckNotFound);
      await assert.rejects(Deck.load("secret"), DeckNotFound);
      assert.deepEqual(await Deck.listAll(), []);
    });
    assert.equal((await withStore(alice, () => Deck.load("secret"))).notes, "alice's plan");
  });

  test("the store follows async work, and parallel requests keep their own", async () => {
    const seen = await Promise.all([
      withStore(alice, async () => { await sleep(20); return deckStore(); }),
      withStore(bob, async () => { await sleep(5); return deckStore(); }),
    ]);
    assert.equal(seen[0], alice);
    assert.equal(seen[1], bob);
  });

  test("with no default store, deck code outside withStore fails instead of guessing", async () => {
    setDefaultStore(null);
    await assert.rejects(deckStore(), NoDeckStore);
    await assert.rejects(Deck.listAll(), NoDeckStore);
    await assert.rejects(service.listDecks(), NoDeckStore);
    assert.equal((await withStore(alice, () => Deck.listAll())).length, 0);
  });

  test("an explicit default store is used outside withStore", async () => {
    setDefaultStore(alice);
    await deck("Default").save();
    assert.deepEqual(await alice.slugs(), ["default"]);
  });
});

describe("deck files by path", () => {
  test("only when Deck.filePaths is on (the dh CLI); the servers load by slug only", async () => {
    const outside = join(temp("dh-outside-"), "secret.json");
    writeFileSync(outside, JSON.stringify(deck("Secret").toJSON()));
    await assert.rejects(Deck.load(outside), DeckNotFound);
    await assert.rejects(Deck.load("../../etc/passwd.json"), DeckNotFound);
    Deck.filePaths = true;
    assert.equal((await Deck.load(outside)).name, "Secret");
  });
});

describe("recommend text filter", () => {
  test("unsupported or hostile patterns are a 400, before any network call", async () => {
    for (const text of ["(.*.*){6}#", "[a-z]+"])
      await assert.rejects(service.recommendCards({ colors: "B", text }), (e: Error) => e.name === "BadRequest" && /a\|b/.test(e.message), text);
  });
});

describe("copyStore", () => {
  test("decks with covers; a missing cover image falls back to the default; a second run skips them", async () => {
    await alice.put("covered", deck("Covered", { cover: { upload: "covered-1234.png" } }).toJSON());
    await alice.putCover("covered-1234.png", PNG, "image/png");
    await alice.put("lost-cover", deck("Lost Cover", { cover: { upload: "gone-9999.png" } }).toJSON());
    await alice.put("plain-deck", deck("Plain Deck", { history: [{ at: "2026-01-01T00:00:00", action: "create", cards: [], board: "all", reason: "" }] }).toJSON());

    const first = await copyStore(alice, bob);
    assert.deepEqual([first.copied, first.skipped, first.failed], [["covered", "lost-cover", "plain-deck"], [], []]);
    assert.deepEqual(await bob.getCover("covered-1234.png"), PNG);
    assert.equal((await bob.get("lost-cover"))!.data.cover ?? null, null, "a missing image falls back to the default cover");
    assert.equal((await bob.get("plain-deck"))!.data.history!.length, 1);

    const again = await copyStore(alice, bob);
    assert.deepEqual([again.copied, again.skipped], [[], ["covered", "lost-cover", "plain-deck"]]);
  });

  test("a deck created in the target after the check is skipped, not overwritten", async () => {
    await alice.put("krenko", deck("Krenko", { notes: "from the copy", cover: { upload: "krenko-1111.png" } }).toJSON());
    await alice.putCover("krenko-1111.png", PNG, "image/png");
    // the target says it has no krenko, and someone creates one (another site) before the copy writes it
    const racing = Object.create(bob) as FileStore;
    racing.has = async (slug: string) => {
      const free = !(await bob.has(slug));
      if (free) await bob.put(slug, deck("Krenko", { notes: "made on the other site" }).toJSON());
      return !free;
    };
    const r = await copyStore(alice, racing);
    assert.deepEqual([r.copied, r.skipped, r.failed], [[], ["krenko"], []]);
    assert.equal((await bob.get("krenko"))!.data.notes, "made on the other site");
    assert.equal(await bob.getCover("krenko-1111.png"), null, "the skipped deck's image is taken back out");
  });

  test("an image never replaces a different one the target has under the same name", async () => {
    const OTHER = new Uint8Array([...PNG.slice(0, 12), 9, 9, 9, 9]);
    await bob.put("renamed", deck("Renamed", { cover: { upload: "shared-5555.png" } }).toJSON());
    await bob.putCover("shared-5555.png", OTHER, "image/png");
    await alice.put("original", deck("Original", { cover: { upload: "shared-5555.png" } }).toJSON());
    await alice.putCover("shared-5555.png", PNG, "image/png");
    await alice.put("same-image", deck("Same Image", { cover: { upload: "same-7777.png" } }).toJSON());
    await alice.putCover("same-7777.png", PNG, "image/png");
    await bob.putCover("same-7777.png", PNG, "image/png");

    const r = await copyStore(alice, bob);
    assert.deepEqual(r.copied, ["original", "same-image"]);
    assert.deepEqual(await bob.getCover("shared-5555.png"), OTHER, "the target's deck keeps its image");
    const moved = ((await bob.get("original"))!.data.cover as { upload: string }).upload;
    assert.match(moved, /^original-[0-9a-f]{8}\.png$/);
    assert.deepEqual(await bob.getCover(moved), PNG, "the copied deck shows its own image under a new name");
    const own = ((await bob.get("same-image"))!.data.cover as { upload: string }).upload;
    assert.match(own, /^same-image-[0-9a-f]{8}\.png$/, "even the same bytes aren't shared with whatever uses the name");
    assert.deepEqual(await bob.getCover(own), PNG);
    assert.deepEqual(await bob.getCover("same-7777.png"), PNG, "the target's own image is left alone");
  });

  test("a forced re-import keeps the deck's own image rather than adding a second copy", async () => {
    await alice.put("krenko", deck("Krenko", { cover: { upload: "krenko-1111.png" } }).toJSON());
    await alice.putCover("krenko-1111.png", PNG, "image/png");
    await copyStore(alice, bob);
    const r = await copyStore(alice, bob, { overwrite: true });
    assert.deepEqual(r.copied, ["krenko"]);
    assert.equal(((await bob.get("krenko"))!.data.cover as { upload: string }).upload, "krenko-1111.png");
    assert.deepEqual(await bob.covers(), ["krenko-1111.png"]);
  });

  test("two copies of one deck at once: the winner keeps its image, the loser leaves nothing behind", async () => {
    const OTHER = new Uint8Array([...PNG.slice(0, 12), 9, 9, 9, 9]);
    const carol = new FileStore(temp("dh-carol-"));
    for (const [store, img, notes] of [[alice, PNG, "alice's"], [carol, OTHER, "carol's"]] as const) {
      await store.put("krenko", deck("Krenko", { notes, cover: { upload: "krenko-1111.png" } }).toJSON());
      await store.putCover("krenko-1111.png", img, "image/png");
    }
    // both copies see an empty target before either writes
    let waiting = 0;
    let release!: () => void;
    const bothChecked = new Promise<void>((r) => (release = r));
    const target = Object.create(bob) as FileStore;
    target.has = async (slug: string) => {
      const there = await bob.has(slug);
      if (++waiting === 2) release();
      await bothChecked;
      return there;
    };
    const [a, c] = await Promise.all([copyStore(alice, target), copyStore(carol, target)]);
    assert.deepEqual([...a.copied, ...c.copied].length, 1, "exactly one copy wins");
    assert.deepEqual([...a.skipped, ...c.skipped], ["krenko"]);
    const won = (await bob.get("krenko"))!.data as { notes: string; cover: { upload: string } };
    assert.deepEqual(await bob.getCover(won.cover.upload), won.notes === "alice's" ? PNG : OTHER, "the winner's deck shows its own image");
    assert.deepEqual(await bob.covers(), [won.cover.upload], "the loser's image was taken back out, and only that");
  });
});

describe("shared cover images", () => {
  test("removing or changing one deck's cover keeps an image another deck still shows", async () => {
    await alice.put("first", deck("First", { cover: { upload: "shared-1234.png" } }).toJSON());
    await alice.put("second", deck("Second", { cover: { upload: "shared-1234.png" } }).toJSON());
    await alice.put("third", deck("Third", { cover: { upload: "shared-1234.png" } }).toJSON());
    await alice.putCover("shared-1234.png", PNG, "image/png");
    await withStore(alice, async () => {
      await service.deleteDeck("first");
      assert.deepEqual(await alice.getCover("shared-1234.png"), PNG, "kept after deleting one deck");
      await service.setCover("second", null);
      assert.deepEqual(await alice.getCover("shared-1234.png"), PNG, "kept after another deck's cover changed");
      await service.uploadCover("third", PNG, "image/png");
    });
    assert.equal(await alice.getCover("shared-1234.png"), null, "removed once no deck shows it");
  });
});
