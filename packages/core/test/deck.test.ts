import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { Deck, DeckNotFound, diffBoards, splitTags } from "../src/index.ts";
import { colorKey } from "../src/colors.ts";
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

beforeEach(() => isolate());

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

  test("load + save of a Python file leaves it byte-identical", () => {
    const original = readFileSync(join(FIXTURES, "python-written.json"), "utf8");
    const d = Deck.load(join(FIXTURES, "python-written.json"));
    assert.equal(JSON.stringify(d.toJSON(), null, 2) + "\n", original);
  });

  test("same text export, with and without tags", () => {
    const d = Deck.load(join(FIXTURES, "python-written.json"));
    assert.equal(d.toText(), readFileSync(join(FIXTURES, "sample.export.txt"), "utf8"));
    assert.equal(d.toText({ tags: true }), readFileSync(join(FIXTURES, "sample.export-tags.txt"), "utf8"));
  });
});

describe("store", () => {
  test("save, load by slug and by unique partial slug, list", () => {
    const d = Deck.fromText(SAMPLE, "Round Trip");
    d.save();
    assert.deepEqual(Deck.load("round-trip").boards, d.boards);
    assert.equal(Deck.load("round").name, "Round Trip");
    new Deck({ name: "Round Two" }).save();
    assert.throws(() => Deck.load("round"), DeckNotFound); // ambiguous
    assert.throws(() => Deck.load("nope"), DeckNotFound);
    const list = Deck.listAll();
    assert.deepEqual(list.map((x) => x.slug), ["round-trip", "round-two"]);
    assert.equal(list[0].cards, 15);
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

describe("deck helpers", () => {
  test("put adds copies without logging; findName matches case-insensitively", () => {
    const d = new Deck({ name: "Helpers" });
    d.put("mainboard", "Sol Ring");
    d.put("mainboard", "Sol Ring", 2);
    assert.equal(d.boards.mainboard["Sol Ring"], 3);
    assert.equal(d.history.length, 0);
    assert.equal(d.findName("mainboard", "sol ring"), "Sol Ring");
    assert.equal(d.findName("maybeboard", "Sol Ring"), undefined);
  });

  test("commandersToMainboard moves each commander into the main deck", () => {
    const d = new Deck({ name: "Helpers", commanders: ["Krenko, Mob Boss"], boards: { mainboard: { "Krenko, Mob Boss": 1 } } });
    d.commandersToMainboard();
    assert.deepEqual(d.commanders, []);
    assert.equal(d.boards.mainboard["Krenko, Mob Boss"], 2);
  });

  test("colorKey: WUBRG order, unknown letters dropped", () => {
    assert.equal(colorKey("GRxW"), "WRG");
    assert.equal(colorKey(["B", "U", "U"]), "UB");
    assert.equal(colorKey(""), "");
  });
});
