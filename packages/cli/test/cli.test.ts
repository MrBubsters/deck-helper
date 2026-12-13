import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { UsageError, parse } from "../src/args.ts";

const ROOT = join(import.meta.dirname, "../../..");
const MAIN = join(import.meta.dirname, "../src/main.ts");
const FAKE = join(import.meta.dirname, "fake-scryfall.ts");

describe("argument parser", () => {
  const spec = {
    help: "",
    positionals: [{ name: "deck" }, { name: "cards", variadic: true }],
    options: {
      board: { type: "string" as const, choices: ["mainboard", "maybeboard"], default: "mainboard" },
      theme: { type: "string" as const, multiple: true },
      add: { type: "string" as const, variadic: true },
      limit: { type: "number" as const, default: 5 },
      "no-lands": { type: "boolean" as const },
      n: { type: "number" as const, short: "n", default: 20 },
    },
  };

  test("positionals, defaults, repeatable, variadic, kebab -> camel, short flags", () => {
    assert.deepEqual(parse(spec, ["d", "Sol Ring", "Mountain", "--theme", "a", "--theme=b", "--add", "X", "Y", "--no-lands", "-n", "3"]), {
      deck: "d", cards: ["Sol Ring", "Mountain"], board: "mainboard", theme: ["a", "b"], add: ["X", "Y"], limit: 5, noLands: true, n: 3,
    });
  });

  test("errors", () => {
    assert.throws(() => parse(spec, ["d"]), /missing <cards>/);
    assert.throws(() => parse(spec, ["d", "x", "--board", "side"]), UsageError);
    assert.throws(() => parse(spec, ["d", "x", "--limit", "many"]), /must be a number/);
    assert.throws(() => parse(spec, ["d", "x", "--nope"]), /unknown option --nope/);
    assert.throws(() => parse(spec, ["d", "x", "--add"]), /at least one value/);
  });
});

describe("dh end to end", () => {
  const root = mkdtempSync(join(tmpdir(), "dh-cli-test-"));
  // DECKHELPER_DATABASE_URL "" reads as unset: a URL in a developer's .env never sends test decks to a real database
  const env = { ...process.env, DECKHELPER_DECKS_DIR: join(root, "decks"), DECKHELPER_CACHE_DIR: join(root, "cache"), DECKHELPER_DATABASE_URL: "" };
  const dh = (args: string[], input?: string) => {
    const r = spawnSync(process.execPath, ["--import", FAKE, MAIN, ...args], { env, input, encoding: "utf8", cwd: tmpdir() });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };

  test("import from stdin (with Moxfield link), show, export with tags", () => {
    const r = dh(["deck", "import", "-", "--name", "Krenko Goblins", "--moxfield-id", "https://moxfield.com/decks/abc"], "Commander\n1 Krenko, Mob Boss #Engine\n\nDeck\n1 Skullclamp #Draw\n10 Mountain\n");
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json(), { slug: "krenko-goblins", commanders: ["Krenko, Mob Boss"], cards: 12 });
    const show = dh(["deck", "show", "krenko"]).json();
    assert.equal(show.sources.moxfield, "https://moxfield.com/decks/abc");
    assert.equal(dh(["deck", "export", "krenko-goblins", "--tags"]).out, "Commander\n1 Krenko, Mob Boss #Engine\n\nDeck\n10 Mountain\n1 Skullclamp #Draw\n");
  });

  test("import from a file path relative to the caller's directory", () => {
    const file = join(root, "list.txt");
    writeFileSync(file, "1 Sol Ring\n");
    const r = spawnSync(process.execPath, ["--import", FAKE, MAIN, "deck", "import", "list.txt", "--name", "From File"], { env, encoding: "utf8", cwd: root });
    assert.equal(r.status, 0, r.stderr);
  });

  test("add (Scryfall), move, note, history, diff, blocks", () => {
    let r = dh(["deck", "add", "krenko-goblins", "Goblin Lackey; Not a card", "--board", "maybeboard", "--reason", "test"]);
    assert.deepEqual(r.json(), { added: ["Goblin Lackey"], not_found: ["Not a card"], board: "maybeboard", count: 12 });
    r = dh(["deck", "move", "krenko-goblins", "Goblin Lackey", "--reason", "promote"]);
    assert.equal(r.json().count, 13);
    assert.equal(dh(["deck", "note", "krenko-goblins", "Go wide."]).json().notes, "Go wide.");
    assert.deepEqual(dh(["deck", "history", "krenko-goblins", "-n", "2"]).json().map((h: any) => h.action), ["add", "move"]);
    assert.deepEqual(dh(["deck", "diff", "krenko-goblins"]).json(), { mainboard: { add: { "Goblin Lackey": 1 }, remove: {} } });
    r = dh(["deck", "block", "krenko-goblins", "Tribal", "--add", "Goblin Lackey", "Krenko, Mob Boss", "--purpose", "goblins"]);
    assert.deepEqual(r.json().block.cards, ["Goblin Lackey", "Krenko, Mob Boss"]);
    assert.deepEqual(dh(["deck", "blocks", "krenko-goblins"]).json().untagged, ["Mountain"]);
    assert.deepEqual(dh(["deck", "block", "krenko-goblins", "Tribal", "--delete"]).json(), { deleted: "Tribal" });
  });

  test("set-commander returns the old commander to the 99", () => {
    const r = dh(["deck", "set-commander", "krenko-goblins", "Goblin Lackey"]);
    assert.deepEqual(r.json(), { commanders: ["Goblin Lackey"], count: 13 });
    assert.equal(dh(["deck", "show", "krenko-goblins"]).json().boards.mainboard["Krenko, Mob Boss"], 1);
  });

  test("push text, mark synced, paths, cache", () => {
    assert.match(dh(["mox", "push", "krenko-goblins", "--text-only"]).out, /^Commander\n1 Goblin Lackey\n/);
    assert.deepEqual(dh(["mox", "mark-synced", "krenko-goblins"]).json(), { synced: "krenko-goblins" });
    assert.deepEqual(dh(["deck", "diff", "krenko-goblins"]).json(), {});
    assert.equal(dh(["paths"]).json().decks_dir, env.DECKHELPER_DECKS_DIR);
    assert.equal(typeof dh(["cache"]).json().deleted, "number");
  });

  test("errors and help: exit codes and messages", () => {
    let r = dh(["deck", "show", "nope"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /No deck 'nope'/);
    r = dh(["deck", "add", "krenko-goblins", "X", "--board", "commandzone"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /--board must be one of/);
    r = dh(["frobnicate"]);
    assert.equal(r.code, 2);
    assert.equal(dh(["--help"]).code, 0);
    assert.match(dh(["deck", "--help"]).out, /import-url/);
    assert.match(dh(["recommend", "--help"]).out, /--role \{counterspell,draw/);
  });

  test("store export: a deck that can't be written fails the run (exit 1) and the report says which", () => {
    assert.equal(dh(["deck", "import", "-", "--name", "Export Check"], "Deck\n10 Mountain\n").code, 0);
    const ok = join(root, "backup-ok");
    let r = dh(["store", "export", ok]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json().failed, []);
    // the destination already has a folder where this deck's file must go
    const broken = join(root, "backup-broken");
    mkdirSync(join(broken, "export-check.json"), { recursive: true });
    r = dh(["store", "export", broken, "--overwrite"]);
    assert.equal(r.code, 1, "a partial copy isn't a success");
    const report = r.json();
    assert.deepEqual(report.failed.map((f: { slug: string }) => f.slug), ["export-check"]);
    assert.ok(report.copied.includes("krenko-goblins"), "the other decks are still copied");
    assert.match(r.err, /1 of \d+ decks failed to copy/);
  });

  test("./dh shim runs from any directory", () => {
    const r = spawnSync(join(ROOT, "dh"), ["deck", "list"], { env, encoding: "utf8", cwd: tmpdir() });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(JSON.parse(r.stdout).some((d: any) => d.slug === "krenko-goblins"));
  });
});
