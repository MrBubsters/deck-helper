import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Deck, DeckConflict, DeckNotFound, FileStore, copyStore, diffBoards, redactUrl, splitTags } from "../src/index.ts";
import * as moxfield from "../src/moxfield.ts";
import { FIXTURES, isolate } from "./helpers.ts";

const SAMPLE = `Commander
1 Krenko, Mob Boss (DDN) 52

Deck
1 Sol Ring (C21) 263 *F*
1x Goblin Warchief
12 Mountain
// comment

Sideboard:
1 Pyroblast

MAYBEBOARD
1 Goblin Lackey
`;

beforeEach(() => {
  isolate();
  Deck.filePaths = true; // these tests load fixtures by path, as the dh CLI may
});
afterEach(() => {
  Deck.filePaths = false;
});

describe("text import/export", () => {
  test("parses sections, quantities, set codes and foil markers", () => {
    const d = Deck.fromText(SAMPLE, "Test");
    assert.deepEqual(d.commanders, ["Krenko, Mob Boss"]);
    assert.deepEqual(d.boards.mainboard, { "Sol Ring": 1, "Goblin Warchief": 1, Mountain: 12 });
    assert.deepEqual(d.boards.sideboard, { Pyroblast: 1 });
    assert.deepEqual(d.boards.maybeboard, { "Goblin Lackey": 1 });
    assert.equal(d.count(), 15);
  });

  test("round-trips through text", () => {
    const d = Deck.fromText(SAMPLE, "Round Trip");
    assert.deepEqual(Deck.fromText(d.toText(), "Round Trip").boards, d.boards);
  });

  test("commander given separately leaves the 99", () => {
    const d = Deck.fromText("1 Krenko, Mob Boss\n1 Sol Ring\n", "X", ["Krenko, Mob Boss"]);
    assert.deepEqual(d.commanders, ["Krenko, Mob Boss"]);
    assert.deepEqual(d.boards.mainboard, { "Sol Ring": 1 });
  });

  test("splits Moxfield and Archidekt tags", () => {
    assert.deepEqual(splitTags("1 Sol Ring (C21) 263 #Ramp #!Mana Rocks"), ["1 Sol Ring (C21) 263", ["Ramp", "Mana Rocks"]]);
    assert.deepEqual(splitTags("1x Sol Ring (c21) 263 [Ramp,Artifact{noDeck}] ^Have,#37d67a^"), ["1x Sol Ring (c21) 263", ["Ramp", "Artifact"]]);
    assert.deepEqual(splitTags("1 Krenko, Mob Boss"), ["1 Krenko, Mob Boss", []]);
    assert.deepEqual(splitTags("1 Fire // Ice #Removal *F*"), ["1 Fire // Ice", ["Removal"]]);
    assert.deepEqual(splitTags("1 Sol Ring (C21) 263 *F*"), ["1 Sol Ring (C21) 263", []]);
  });
});

describe("compatibility with decks written by the Python version", () => {
  const text = readFileSync(join(FIXTURES, "sample.txt"), "utf8");

  test("same parse → byte-identical JSON", () => {
    const d = Deck.fromText(text, "Python Written");
    d.history = [{ at: "2026-11-08T10:00:00", action: "import", cards: [], board: "all", reason: "fixture" }];
    d.sources = { moxfield: "https://moxfield.com/decks/abc" };
    d.notes = "Go wide — then Impact Tremors.\nSecond line.";
    assert.equal(JSON.stringify(d.toJSON(), null, 2) + "\n", readFileSync(join(FIXTURES, "python-written.json"), "utf8"));
  });

  test("load + save of a Python file leaves it byte-identical", async () => {
    const original = readFileSync(join(FIXTURES, "python-written.json"), "utf8");
    const d = await Deck.load(join(FIXTURES, "python-written.json"));
    assert.equal(JSON.stringify(d.toJSON(), null, 2) + "\n", original);
  });

  test("same text export, with and without tags", async () => {
    const d = await Deck.load(join(FIXTURES, "python-written.json"));
    assert.equal(d.toText(), readFileSync(join(FIXTURES, "sample.export.txt"), "utf8"));
    assert.equal(d.toText({ tags: true }), readFileSync(join(FIXTURES, "sample.export-tags.txt"), "utf8"));
  });
});

describe("store", () => {
  test("save, load by slug and by unique partial slug, list", async () => {
    const d = Deck.fromText(SAMPLE, "Round Trip");
    await d.save();
    assert.deepEqual((await Deck.load("round-trip")).boards, d.boards);
    assert.equal((await Deck.load("round")).name, "Round Trip");
    await new Deck({ name: "Round Two" }).save();
    await assert.rejects(Deck.load("round"), DeckNotFound); // ambiguous
    await assert.rejects(Deck.load("nope"), DeckNotFound);
    const list = await Deck.listAll();
    assert.deepEqual(list.map((x) => x.slug), ["round-trip", "round-two"]);
    assert.equal(list[0].cards, 15);
  });

  test("the file store writes the same bytes as before, and copyStore moves decks and covers between stores", async () => {
    const { decks } = isolate();
    const d = await Deck.load(join(FIXTURES, "python-written.json"));
    const where = await d.save();
    assert.equal(where, join(decks, "python-written.json"));
    assert.equal(readFileSync(where, "utf8"), readFileSync(join(FIXTURES, "python-written.json"), "utf8"));
    const from = new FileStore(decks);
    await from.putCover("python-written-ab12cd34.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png");
    const raw = JSON.parse(readFileSync(where, "utf8"));
    await from.put("python-written", { ...raw, cover: { upload: "python-written-ab12cd34.png" } }, { overwrite: true });
    const to = new FileStore(join(decks, "..", "copy"));
    const r = await copyStore(from, to);
    assert.deepEqual([r.copied, r.covers], [["python-written"], 1]);
    assert.deepEqual(await to.getCover("python-written-ab12cd34.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    assert.deepEqual((await copyStore(from, to)).skipped, ["python-written"]); // already there
    assert.equal(await from.getCover("../python-written.json"), null); // cover names never leave the covers dir
  });

  test("the file store versions decks: stale saves, slug collisions and lost renames are conflicts", async () => {
    const { decks } = isolate();
    const s = new FileStore(decks);
    const v1 = await s.put("ver", { ...new Deck({ name: "Ver" }).toJSON() });
    assert.equal((await s.get("ver"))!.version, v1);
    await assert.rejects(s.put("ver", new Deck({ name: "Ver", notes: "other" }).toJSON()), DeckConflict); // create-only
    const v2 = await s.put("ver", { ...new Deck({ name: "Ver" }).toJSON(), notes: "A" }, { expected: v1 });
    await assert.rejects(s.put("ver", { ...new Deck({ name: "Ver" }).toJSON(), notes: "B" }, { expected: v1 }), DeckConflict);
    assert.equal((await s.get("ver"))!.data.notes, "A");
    await s.put("taken", new Deck({ name: "Taken" }).toJSON());
    await assert.rejects(s.put("taken", new Deck({ name: "Taken" }).toJSON(), { expected: v2, from: "ver" }), DeckConflict);
    assert.equal(await s.has("ver"), true);
    const moved = await s.put("ver-2", new Deck({ name: "Ver 2" }).toJSON(), { expected: v2, from: "ver" });
    assert.deepEqual([await s.has("ver"), (await s.get("ver-2"))!.version], [false, moved]);
    await assert.rejects(s.put("ver", new Deck({ name: "Ver" }).toJSON(), { expected: v2 }), DeckConflict); // deleted elsewhere
    await s.put("taken", new Deck({ name: "Forced" }).toJSON(), { overwrite: true });
    assert.equal((await s.get("taken"))!.data.name, "Forced");
    assert.deepEqual(await s.slugs(), ["taken", "ver-2"]); // no temp files left behind
  });

  test("two concurrent edits of one deck: the second save is refused, not lost", async () => {
    await new Deck({ name: "Race" }).save();
    const [a, b] = await Promise.all([Deck.load("race"), Deck.load("race")]);
    a.add(["Sol Ring"]);
    b.add(["Mountain"]);
    await a.save();
    await assert.rejects(b.save(), DeckConflict);
    assert.deepEqual((await Deck.load("race")).boards.mainboard, { "Sol Ring": 1 });
  });

  test("redactUrl removes passwords from the userinfo and the query string", () => {
    assert.equal(redactUrl("postgres://u:secret@db:5432/x"), "postgres://u@db:5432/x");
    assert.equal(redactUrl("postgres://u@db/x?password=secret&sslmode=require&sslpassword=k"), "postgres://u@db/x?sslmode=require");
  });
});

describe("editing and diff", () => {
  test("add / remove / move keep history and produce the right diff", () => {
    const d = Deck.fromText(SAMPLE, "Diff");
    moxfield.markSynced(d);
    d.remove(["sol ring"]);
    d.add(["Skullclamp"]);
    d.move(["Goblin Lackey"], "maybeboard", "mainboard");
    const local = { commanders: Object.fromEntries(d.commanders.map((c) => [c, 1])), ...d.boards };
    const diff = diffBoards(d.remote!, local);
    assert.deepEqual(diff.mainboard.add, { Skullclamp: 1, "Goblin Lackey": 1 });
    assert.deepEqual(diff.mainboard.remove, { "Sol Ring": 1 });
    assert.deepEqual(diff.maybeboard.remove, { "Goblin Lackey": 1 });
    assert.deepEqual(d.history.map((h) => h.action), ["sync", "remove", "add", "move"]);
  });

  test("removing more copies than exist reports the extras as missing", () => {
    const d = new Deck({ name: "X", boards: { mainboard: { Mountain: 1 } } });
    const [removed, missing] = d.remove(["Mountain", "Mountain"]);
    assert.deepEqual(removed, ["Mountain"]);
    assert.deepEqual(missing, ["Mountain"]);
  });

  test("blocks: upsert, tag, membership", () => {
    const d = new Deck({ name: "B" });
    d.tag("Sol Ring", ["Ramp", "Rocks"]);
    d.upsertBlock("ramp", { purpose: "go fast" });
    assert.equal(d.blocks.length, 2);
    assert.equal(d.block("RAMP")?.purpose, "go fast");
    assert.deepEqual(d.blocksOf("Sol Ring"), ["Ramp", "Rocks"]);
  });
});
