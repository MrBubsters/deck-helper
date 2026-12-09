import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { BadRequest, NotFound, TOOLS, callTool, service as svc, slugify, validate, schema as s } from "../src/index.ts";
import { deckColors, roles, primaryType } from "../src/analysis.ts";
import { copyLimit, formatRules, normalizeFormat } from "../src/formats.ts";
import { score } from "../src/recommend.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isolate, mockFetch } from "./helpers.ts";

/** A fake Scryfall: every name resolves to a plausible card except "Not a card"; Spellbook/Archidekt canned. */
function fakeServices(extra: (method: string, url: string, body: any) => unknown = () => undefined) {
  const card = (name: string) => ({
    id: name, name, cmc: 2, type_line: name.includes("Mountain") ? "Basic Land — Mountain" : "Artifact",
    oracle_text: name === "Skullclamp" ? "Whenever equipped creature dies, draw two cards." : "{T}: Add {C}.",
    color_identity: [], legalities: { commander: "legal", standard: "legal", pauper: name === "Sol Ring" ? "not_legal" : "legal", vintage: name === "Sol Ring" ? "restricted" : "legal" }, prices: { usd: "1.00" }, image_uris: { art_crop: `art:${name}` },
  });
  return mockFetch((method, url, body) => {
    const x = extra(method, url, body);
    if (x !== undefined) return x;
    if (url.includes("/cards/collection"))
      return { data: body.identifiers.map((i: { name: string }) => i.name).filter((n: string) => n.toLowerCase() !== "not a card").map(card) };
    if (url.includes("/cards/named")) return { status: 404, error: {} };
    if (url.includes("/cards/search")) return { status: 404, error: {} }; // no other printings: every card keeps the one above
    throw new Error(`unexpected request ${method} ${url}`);
  });
}

let restore: (() => void) | undefined;
beforeEach(() => {
  isolate();
  restore = fakeServices().restore;
});
afterEach(() => restore?.());

describe("deck operations", () => {
  beforeEach(async () => {
    await svc.createDeck("Svc Test", { commanders: ["Krenko, Mob Boss"], notes: "goblins go wide", force: true });
  });

  test("comparePhysical reports missing and extra cards", async () => {
    await svc.addCards("svc-test", ["Skullclamp", "Sol Ring", "Mountain", "Mountain"]);
    await svc.addCards("svc-test", ["Goblin Bombardment"], { board: "maybeboard" });
    const same = svc.comparePhysical("svc-test", { "krenko, mob boss": 1, Skullclamp: 1, "Sol Ring": 1, Mountain: 2 });
    assert.equal(same.in_sync, true);
    assert.equal(same.matched, 5);
    const r = svc.comparePhysical("svc-test", { "Krenko, Mob Boss": 1, Skullclamp: 1, Mountain: 3, "Goblin Bombardment": 1, "Lightning Bolt": 1 });
    assert.equal(r.in_sync, false);
    assert.deepEqual(r.missing, [{ name: "Sol Ring", expected: 1, physical: 0 }]);
    assert.deepEqual(r.extra, [
      { name: "Goblin Bombardment", expected: 0, physical: 1, board: "maybeboard" },
      { name: "Lightning Bolt", expected: 0, physical: 1, board: null },
      { name: "Mountain", expected: 2, physical: 3, board: null },
    ]);
    assert.equal(r.expected_count, 5);
    assert.equal(r.physical_count, 7);
  });

  test("add / remove / move with history", async () => {
    const r = await svc.addCards("svc-test", ["Skullclamp", "Not a card"], { reason: "draw" });
    assert.deepEqual(r.added, ["Skullclamp"]);
    assert.deepEqual(r.not_found, ["Not a card"]);
    assert.equal(r.count, 2);
    await svc.addCards("svc-test", ["Goblin Lackey"], { board: "maybeboard", reason: "maybe" });
    svc.moveCards("svc-test", ["Goblin Lackey"], { reason: "promote" });
    const d = await svc.getDeck("svc-test");
    assert.deepEqual(d.boards, { mainboard: { "Goblin Lackey": 1, Skullclamp: 1 }, maybeboard: {}, sideboard: {} });
    assert.deepEqual(svc.removeCards("svc-test", ["skullclamp"], { reason: "cut" }).removed, ["Skullclamp"]);
    assert.deepEqual(svc.history("svc-test").map((h) => h.action), ["create", "add", "add", "move", "remove"]);
  });

  test("rename: the slug follows the name, trims, refuses empty names", async () => {
    const dir = process.env.DECKHELPER_DECKS_DIR!;
    assert.deepEqual(svc.renameDeck("svc-test", "  Goblin Swarm "), { slug: "goblin-swarm", name: "Goblin Swarm", from: "svc-test" });
    assert.ok(!existsSync(join(dir, "svc-test.json")) && existsSync(join(dir, "goblin-swarm.json")));
    const d = await svc.getDeck("goblin-swarm");
    assert.equal(d.name, "Goblin Swarm");
    assert.deepEqual(d.commanders, ["Krenko, Mob Boss"]); // same deck, moved
    assert.equal(d.history.at(-1)!.action, "rename");
    assert.match(d.history.at(-1)!.reason, /svc-test -> goblin-swarm/);
    assert.throws(() => svc.renameDeck("goblin-swarm", "   "), BadRequest);
    // A rename that keeps the slug (case/punctuation only) doesn't move the file.
    assert.equal(svc.renameDeck("goblin-swarm", "Goblin swarm!").slug, "goblin-swarm");
    // A duplicate renamed to a taken name gets the next free slug; renaming it again to the same name keeps that slug.
    const copy = svc.duplicateDeck("goblin-swarm");
    assert.equal(copy.slug, "goblin-swarm-copy");
    assert.equal(svc.renameDeck(copy.slug, "Goblin Swarm").slug, "goblin-swarm-2");
    assert.equal(svc.renameDeck("goblin-swarm-2", "Goblin Swarm").slug, "goblin-swarm-2");
    assert.equal(svc.renameDeck("goblin-swarm-2", "Arna").slug, "arna");
    assert.equal((await svc.getDeck("goblin-swarm")).name, "Goblin swarm!"); // the original is untouched
  });

  test("printings: a chosen printing sets the card's price and art in that deck only", async () => {
    restore?.();
    const UUID_LEA = "11111111-1111-4111-8111-111111111111", UUID_C21 = "22222222-2222-4222-8222-222222222222";
    const print = (id: string, set: string, usd: string | null) => ({
      id, name: "Sol Ring", set, set_name: `Set ${set}`, collector_number: "7", finishes: ["nonfoil"], prices: { usd },
      legalities: { commander: "legal" }, image_uris: { small: `small:${set}`, normal: `normal:${set}`, art_crop: `art:${set}` },
    });
    const prints = [print(UUID_LEA, "lea", "900.00"), print("promo", "prm", null), print(UUID_C21, "c21", "1.25")];
    restore = fakeServices((method, url, body) => {
      if (url.includes("/cards/search") && url.includes("unique=prints")) return { data: prints };
      if (url.includes("/cards/collection") && body.identifiers[0].id) return { data: prints.filter((p) => body.identifiers.some((i: { id: string }) => i.id === p.id)) };
      return undefined;
    }).restore;
    await svc.addCards("svc-test", ["Sol Ring"], { reason: "ramp" });

    const listed = await svc.cardPrintings("Sol Ring");
    assert.deepEqual(listed.printings.map((p) => [p.set, p.usd]), [["c21", 1.25], ["lea", 900], ["prm", null]]); // cheapest first, unpriced last
    assert.equal(listed.default_id, "Sol Ring"); // the printing the name lookup gave, which the deck uses by default

    const set = await svc.setPrinting("svc-test", "sol ring", "LEA", { reason: "the one I own" });
    assert.equal(set.printing?.scryfall_id, UUID_LEA);
    const deck = await svc.getDeck("svc-test", { with_cards: true });
    assert.deepEqual(deck.printings, { "Sol Ring": UUID_LEA });
    assert.deepEqual([deck.cards!["Sol Ring"].usd, deck.cards!["Sol Ring"].set, deck.cards!["Sol Ring"].images.normal], [900, "lea", "normal:lea"]);
    assert.equal(deck.cards!["Sol Ring"].oracle_text, "{T}: Add {C}."); // the card itself is unchanged
    assert.equal((await svc.analyze("svc-test")).est_price_usd, 900);
    assert.equal(deck.history.at(-1)?.reason, "LEA #7 ($900.00): the one I own");
    assert.equal((await svc.cards(["Sol Ring"])).cards[0].usd, 1); // outside the deck the card is still its default printing

    assert.equal((await svc.setPrinting("svc-test", "Sol Ring", "c21/7")).printing?.scryfall_id, UUID_C21);
    assert.equal((await svc.setPrinting("svc-test", "Sol Ring", UUID_LEA)).printing?.set, "lea");
    await assert.rejects(() => svc.setPrinting("svc-test", "Sol Ring", "zzz"), BadRequest);
    await assert.rejects(() => svc.setPrinting("svc-test", "Mountain", "lea"), NotFound);

    assert.equal((await svc.setPrinting("svc-test", "Sol Ring", "cheapest")).printing, null);
    assert.equal((await svc.getDeck("svc-test")).printings, undefined);
    assert.equal((await svc.analyze("svc-test")).est_price_usd, 1);

    await svc.setPrinting("svc-test", "Sol Ring", "lea");
    svc.removeCards("svc-test", ["Sol Ring"], { reason: "cut" });
    assert.equal((await svc.getDeck("svc-test")).printings, undefined); // the choice leaves with the card
  });

  test("set quantity", async () => {
    await svc.setQuantity("svc-test", "Mountain", 3, { reason: "lands" });
    assert.deepEqual((await svc.getDeck("svc-test")).boards, { mainboard: { Mountain: 3 }, maybeboard: {}, sideboard: {} });
    await svc.setQuantity("svc-test", "mountain", 1);
    assert.equal(((await svc.getDeck("svc-test")).boards as any).mainboard.Mountain, 1);
    await svc.setQuantity("svc-test", "Mountain", 0);
    assert.deepEqual(((await svc.getDeck("svc-test")).boards as any).mainboard, {});
    await assert.rejects(() => svc.setQuantity("svc-test", "Mountain", -1), BadRequest);
  });

  test("errors", async () => {
    await assert.rejects(() => svc.getDeck("no-such-deck"), NotFound);
    await assert.rejects(() => svc.addCards("svc-test", ["Sol Ring"], { board: "commandzone" }), BadRequest);
    await assert.rejects(() => svc.createDeck("Svc Test"), BadRequest); // exists
    await assert.rejects(() => svc.setCommanders("svc-test", ["A", "B", "C"]), BadRequest);
  });

  test("set commanders moves cards in and out of the 99", async () => {
    svc.importText("1 Krenko, Mob Boss\n1 Sol Ring\n1 Goblin Chieftain\n", "Cmdr Fix", { force: true });
    assert.equal((await svc.getDeck("cmdr-fix")).card_count, 3);
    await svc.setCommanders("cmdr-fix", ["Krenko, Mob Boss"]);
    let d: any = await svc.getDeck("cmdr-fix");
    assert.deepEqual(d.commanders, ["Krenko, Mob Boss"]);
    assert.equal(d.card_count, 3);
    await svc.setCommanders("cmdr-fix", ["Goblin Chieftain"]);
    d = await svc.getDeck("cmdr-fix");
    assert.ok("Krenko, Mob Boss" in d.boards.mainboard);
    assert.ok(!("Goblin Chieftain" in d.boards.mainboard));
    await svc.setCommanders("cmdr-fix", []);
    assert.deepEqual((await svc.getDeck("cmdr-fix") as any).boards.mainboard, { "Krenko, Mob Boss": 1, "Sol Ring": 1, "Goblin Chieftain": 1 });
  });

  test("import text with a Moxfield source, publish plan, mark synced", async () => {
    const r = svc.importText("Commander\n1 Krenko, Mob Boss\n\nDeck\n2 Mountain\n", "Txt", { source_url: "https://moxfield.com/decks/abc123", force: true });
    assert.equal(r.cards, 3);
    assert.equal(((await svc.getDeck("txt")) as any).sources.moxfield, "https://moxfield.com/decks/abc123");
    await svc.addCards("txt", ["Skullclamp"], { reason: "x" });
    const plan = svc.publishPlan("txt");
    assert.deepEqual(plan.changes_since_last_pull, { mainboard: { add: { Skullclamp: 1 }, remove: {} } });
    assert.ok(plan.bulk_edit_text.includes("1 Skullclamp"));
    svc.markSynced("txt");
    assert.deepEqual(svc.diff("txt"), {});
  });

  test("deck list carries commander art and color identity", async () => {
    const list = await svc.listDecks();
    assert.equal(list[0].commander_art, "art:Krenko, Mob Boss");
    assert.equal(list[0].color_identity, "");
  });

  test("deck oracle lines", async () => {
    await svc.addCards("svc-test", ["Skullclamp"]);
    const o = await svc.deckOracle("svc-test");
    assert.equal(o.cards[0], "1x Krenko, Mob Boss [COMMANDER] | - | Artifact | {T}: Add {C}.");
  });
});

describe("blocks", () => {
  test("import tags, suggestions, conflicts, review, edit, delete", () => {
    svc.importText("Commander\n1 Krenko, Mob Boss #Engine\n\nDeck\n1 Skullclamp #Draw #Sac\n1 Goblin Bombardment #Sac\n1 Sol Ring\n", "Blk", { force: true });
    let b = svc.getBlocks("blk");
    assert.deepEqual(Object.fromEntries(b.blocks.map((x) => [x.name, x.cards])), { Engine: ["Krenko, Mob Boss"], Draw: ["Skullclamp"], Sac: ["Skullclamp", "Goblin Bombardment"] });
    assert.deepEqual(b.untagged, ["Sol Ring"]);
    const r = svc.setBlocks("blk", [
      { name: "Ramp", purpose: "cast Krenko early", cards: ["sol ring", "Not In Deck"] },
      { name: "Go wide", purpose: "make goblins", cards: ["Krenko, Mob Boss", "Skullclamp"] },
      { name: "sac", purpose: "should conflict", cards: ["Sol Ring"] },
    ]);
    assert.deepEqual(r.written, ["Ramp", "Go wide"]);
    assert.deepEqual(r.conflicts, ["sac"]);
    assert.deepEqual(r.not_in_deck, { Ramp: ["Not In Deck"] });
    assert.deepEqual(r.untagged, []);
    svc.setBlocks("blk", [{ name: "Burn", purpose: "x", cards: ["Goblin Bombardment"] }]); // replaces suggestions only
    assert.deepEqual(svc.getBlocks("blk").blocks.map((x) => x.name), ["Engine", "Draw", "Sac", "Burn"]);
    svc.reviewSuggestions("blk");
    assert.ok(svc.getBlocks("blk").blocks.every((x) => !x.suggested));
    svc.editBlock("blk", "Burn", { rename: "Damage", add: ["Sol Ring"], remove: ["goblin bombardment"] });
    assert.deepEqual(svc.getBlocks("blk").blocks.at(-1)!.cards, ["Sol Ring"]);
    assert.throws(() => svc.editBlock("blk", "Damage", { rename: "draw" }), BadRequest);
    svc.removeCards("blk", ["Skullclamp"]);
    assert.equal(svc.getBlocks("blk").card_blocks.Skullclamp, undefined);
    assert.ok(svc.deckText("blk", { tags: true }).includes("1 Goblin Bombardment #Sac"));
    svc.deleteBlock("blk", "Damage");
    assert.ok(!svc.getBlocks("blk").blocks.some((x) => x.name === "Damage"));
    assert.throws(() => svc.deleteBlock("blk", "Damage"), NotFound);
    b = svc.getBlocks("blk");
    assert.equal(b.blocks.length, 3);
  });

  test("dismissing suggestions", () => {
    svc.importText("1 Sol Ring\n1 Mountain\n", "Dis", { force: true });
    svc.setBlocks("dis", [{ name: "A", purpose: "", cards: ["Sol Ring"] }, { name: "B", purpose: "", cards: ["Mountain"] }]);
    assert.deepEqual(svc.reviewSuggestions("dis", { accept: ["a"], dismiss_rest: true }), { accepted: ["A"], dismissed: ["B"] });
    assert.deepEqual(svc.getBlocks("dis").blocks.map((b) => [b.name, b.suggested]), [["A", false]]);
  });
});

describe("combos", () => {
  test("service combines find + estimate: ordering, flags, maybeboard completes", async () => {
    restore?.();
    const v = (id: string, cards: string[], produces: string[], popularity = 10) => ({
      id, popularity, uses: cards.map((n) => ({ card: { name: n }, zoneLocations: ["B"] })), produces: produces.map((p) => ({ feature: { name: p } })),
      requires: [], description: "Do it.", bracketTag: "S",
    });
    restore = fakeServices((_m, url) => {
      if (url.includes("find-my-combos"))
        return { results: { identity: "UBR",
          included: [v("1-2-3", ["Lithoform Engine", "Tezzeret the Seeker", "Thran Dynamo"], ["Infinite colorless mana"]), v("4-5", ["Dramatic Reversal", "Isochron Scepter"], ["Infinite colorless mana"])],
          almostIncluded: [v("9-1", ["Hullbreaker Horror", "Sol Ring"], ["Infinite colorless mana"], 500), v("9-2", ["Cybermen Squadron", "Blightsteel Colossus"], ["Each opponent loses the game"], 50), v("9-3", ["The One Ring", "Master Transmuter"], ["Lock"], 900)],
          almostIncludedByAddingColors: [v("x", ["A", "B"], ["Infinite mana"])] } };
      if (url.includes("estimate-bracket"))
        return { bracketTag: "S", cards: [{ card: { name: "The One Ring" }, gameChanger: true }], combos: [{ combo: { id: "4-5" }, definitelyTwoCard: true, speed: 3, relevant: true }] };
      return undefined;
    }).restore;
    svc.importText("Commander\n1 Tezzeret the Seeker\n\nDeck\n1 Lithoform Engine\n1 Thran Dynamo\n1 Dramatic Reversal\n1 Isochron Scepter\n1 Sol Ring\n1 Cybermen Squadron\n1 Master Transmuter\n\nMaybeboard\n1 Blightsteel Colossus\n", "Combo Test", { force: true });
    const r = await svc.combos("combo-test");
    assert.equal(r.bracket_estimate!.label, "Spicy");
    assert.deepEqual(r.bracket_estimate!.game_changers, ["The One Ring"]);
    assert.ok(!("combo_flags" in r.bracket_estimate!));
    assert.deepEqual(r.included[0].cards.map((c) => c.name), ["Dramatic Reversal", "Isochron Scepter"]); // two-card first
    assert.equal(r.included[0].flags?.two_card, true);
    assert.deepEqual(r.maybeboard_completes.map((c) => c.missing), [["Blightsteel Colossus"]]);
    assert.equal(r.maybeboard_completes[0].wins, true);
    assert.deepEqual(r.almost.map((c) => c.missing), [["The One Ring"], ["Hullbreaker Horror"]]); // by popularity
    assert.equal(r.almost_total, 3);
    assert.equal(r.almost_other_colors, 1);

    // Brackets are a Commander system: no estimate for constructed formats, but combo flags still apply.
    svc.setFormat("combo-test", "vintage");
    const v2 = await svc.combos("combo-test");
    assert.equal(v2.bracket_estimate, null);
    assert.equal(v2.included.find((c) => c.id === "4-5")?.flags?.two_card, true);
    assert.ok([...v2.included, ...v2.almost].every((c) => c.bracket === null && c.bracket_tag === null));
  });
});

describe("analysis + scoring", () => {
  test("role tags and primary type", () => {
    assert.ok(roles({ type_line: "Artifact", oracle_text: "{T}: Add {C}{C}." }).includes("ramp"));
    assert.ok(roles({ type_line: "Instant", oracle_text: "Destroy target creature." }).includes("removal"));
    assert.deepEqual(roles({ type_line: "Land", oracle_text: "{T}: Add {R}." }), ["land"]);
    assert.ok(roles({ type_line: "Sorcery", oracle_text: "Search your library for a card, put it into your hand." }).includes("tutor"));
    assert.ok(!roles({ type_line: "Sorcery", oracle_text: "Search your library for a basic land card." }).includes("tutor"));
    assert.ok(roles({ type_line: "Instant", oracle_text: "Exile target card from a graveyard." }).length === 0);
    assert.equal(primaryType({ type_line: "Artifact Creature — Golem" }), "Creature");
    assert.equal(primaryType({ type_line: "Land // Land" }), "Land");
  });

  test("analyze: curve, roles, issues", async () => {
    svc.importText("Commander\n1 Krenko, Mob Boss\n\nDeck\n1 Skullclamp\n2 Sol Ring\n10 Mountain\n", "Ana", { force: true });
    const a = await svc.analyze("ana", true);
    assert.equal(a.card_count, 14);
    assert.deepEqual(a.curve, { "2": 3 });
    assert.equal(a.types.Land, 10);
    assert.ok(a.issues.includes("Singleton violation: 2x Sol Ring"));
    assert.ok(a.issues.some((i) => i.startsWith("Deck has 14 cards")));
    assert.deepEqual(a.role_cards?.draw, ["Skullclamp"]);
    assert.equal(a.role_gaps.land, "10 (want 35-38)");
    assert.equal(a.est_price_usd, 13);
  });

  test("formats: aliases and copy limits", () => {
    assert.equal(normalizeFormat("EDH"), "commander");
    assert.equal(normalizeFormat("pauperEdh"), "paupercommander");
    assert.equal(normalizeFormat("historicBrawl"), "brawl");
    assert.equal(normalizeFormat("Standard"), "standard");
    assert.equal(normalizeFormat("nope"), null);
    const std = formatRules("standard");
    assert.equal(copyLimit({ type_line: "Instant", oracle_text: "" }, std), 4);
    assert.equal(copyLimit({ type_line: "Basic Land — Island", oracle_text: "" }, std), Infinity);
    assert.equal(copyLimit({ type_line: "Creature", oracle_text: "A deck can have up to seven cards named Seven Dwarves." }, std), 7);
    assert.equal(copyLimit({ type_line: "Artifact", oracle_text: "" }, formatRules("vintage"), "restricted"), 1);
    assert.equal(formatRules("custom").known, false);
  });

  test("analyze: constructed format rules (pauper)", async () => {
    svc.importText("Deck\n5 Skullclamp\n1 Sol Ring\n40 Mountain\n\nSideboard\n16 Mountain\n", "Pau", { force: true });
    svc.setFormat("pau", "pauper");
    const a = await svc.analyze("pau");
    assert.equal(a.format, "pauper");
    assert.ok(a.issues.includes("Too many copies (max 4): 5x Skullclamp"), a.issues.join("; "));
    assert.ok(a.issues.includes("Not Pauper-legal: Sol Ring (not legal)"));
    assert.ok(a.issues.includes("Deck has 46 cards (needs at least 60)"));
    assert.ok(a.issues.includes("Sideboard has 16 cards (max 15)"));
    assert.ok(!a.issues.some((i) => i.startsWith("Singleton")));
    assert.equal(a.role_gaps.ramp, undefined); // constructed targets only check lands
  });

  test("deck colors: commander identity vs. main deck colors", () => {
    const cards = { Cmdr: { color_identity: ["R"] }, Bolt: { color_identity: ["R"] }, Counterspell: { color_identity: ["U"] }, Wastes: { color_identity: [] } };
    const main = { Bolt: 4, Counterspell: 4 };
    assert.equal(deckColors({ format: "commander", commanders: ["Cmdr"], boards: { mainboard: main } }, cards), "R");
    assert.equal(deckColors({ format: "standard", commanders: [], boards: { mainboard: main } }, cards), "UR");
    assert.equal(deckColors({ format: "standard", commanders: [], boards: { mainboard: { Wastes: 20 } } }, cards), "");
  });

  test("deck list: constructed decks get main-deck colors and format size", async () => {
    svc.importText("Deck\n4 Skullclamp\n56 Mountain\n", "Lst", { format: "standard", force: true });
    const d = (await svc.listDecks()).find((x) => x.slug === "lst")!;
    assert.equal(d.cards, 60);
    assert.deepEqual(d.deck_size, { min: 60 });
    assert.equal(d.format_label, "Standard");
    assert.equal(d.commander_art, "art:Skullclamp"); // most-played nonland card
  });

  test("cover art: card, url, upload, reset, delete", async () => {
    svc.importText("Deck\n4 Skullclamp\n56 Mountain\n", "Cov", { format: "standard", force: true });
    await assert.rejects(svc.setCover("cov", { card: "Sol Ring" }), BadRequest); // not in the deck
    await svc.setCover("cov", { card: "Skullclamp" });
    assert.equal((await svc.listDecks()).find((x) => x.slug === "cov")!.commander_art, "art:Skullclamp");
    await assert.rejects(svc.setCover("cov", { url: "javascript:alert(1)" }), BadRequest);
    assert.deepEqual((await svc.setCover("cov", { url: "https://example.com/a.png" })).cover, { url: "https://example.com/a.png" });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    assert.throws(() => svc.uploadCover("cov", png, "image/svg+xml"), BadRequest);
    assert.throws(() => svc.uploadCover("cov", new Uint8Array(12), "image/png"), BadRequest); // contents aren't a PNG
    const { cover } = svc.uploadCover("cov", png, "image/png");
    assert.ok("upload" in cover! && cover.upload.endsWith(".png"));
    assert.deepEqual(svc.coverFile("cov")?.bytes, png);
    const file = join(process.env.DECKHELPER_DECKS_DIR!, "covers", (cover as { upload: string }).upload);
    assert.ok(existsSync(file));
    await svc.setCover("cov", null); // reset removes the uploaded file
    assert.ok(!existsSync(file));
    assert.equal(svc.coverFile("cov"), null);
    svc.uploadCover("cov", png, "image/png");
    const again = (await svc.getDeck("cov")).cover as { upload: string };
    svc.deleteDeck("cov"); // deleting the deck removes its upload too
    assert.ok(!existsSync(join(process.env.DECKHELPER_DECKS_DIR!, "covers", again.upload)));
  });

  test("duplicate: full copy, unlinked from the host, own cover upload", async () => {
    svc.importText("Commander\n1 Krenko, Mob Boss\nDeck\n1 Skullclamp #Draw\n98 Mountain\nMaybeboard\n1 Sol Ring\n", "Dup", { source_url: "https://moxfield.com/decks/abc123", force: true });
    svc.setNotes("dup", "goblins");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const orig = svc.uploadCover("dup", png, "image/png").cover as { upload: string };
    const r = svc.duplicateDeck("dup");
    assert.equal(r.name, "Dup (copy)");
    assert.equal(r.slug, "dup-copy");
    const a = await svc.getDeck("dup"), b = await svc.getDeck(r.slug);
    assert.deepEqual(b.boards, a.boards);
    assert.deepEqual(b.commanders, a.commanders);
    assert.deepEqual(b.blocks, a.blocks);
    assert.equal(b.notes, "goblins");
    assert.equal(b.moxfield_id, null);
    assert.deepEqual(b.sources, {});
    assert.deepEqual(b.history.map((h) => h.action), ["duplicate"]);
    const copy = b.cover as { upload: string };
    assert.notEqual(copy.upload, orig.upload);
    assert.deepEqual(svc.coverFile(r.slug)?.bytes, png);
    svc.deleteDeck("dup"); // the copy keeps its own cover file
    assert.deepEqual(svc.coverFile(r.slug)?.bytes, png);
    assert.equal(svc.duplicateDeck(r.slug, { name: "Dup (copy)" }).slug, "dup-copy-2"); // same slug, different deck file
    assert.equal(svc.duplicateDeck(r.slug).name, "Dup (copy) (copy)");
    assert.throws(() => svc.duplicateDeck(r.slug, { slug: "dup-copy" }), BadRequest); // an explicit slug is never changed
  });

  test("deck tokens: related tokens by id, printings merged, makers listed", async () => {
    restore?.();
    const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const TOKENS: Record<string, any> = {
      [ID(1)]: { id: ID(1), oracle_id: "o-treasure", name: "Treasure", type_line: "Token Artifact — Treasure", oracle_text: "{T}, Sacrifice this artifact: Add one mana of any color.", image_uris: { normal: "img:treasure-a", art_crop: "art:treasure-a" } },
      [ID(2)]: { id: ID(2), oracle_id: "o-treasure", name: "Treasure", type_line: "Token Artifact — Treasure", oracle_text: "{T}, Sacrifice this artifact: Add one mana of any color.", image_uris: { normal: "img:treasure-b" } },
      [ID(3)]: { id: ID(3), oracle_id: "o-goblin", name: "Goblin", type_line: "Token Creature — Goblin", power: "1", toughness: "1", colors: ["R"], oracle_text: "", image_uris: { normal: "img:goblin" } },
    };
    const parts: Record<string, string[]> = { "Krenko, Mob Boss": [ID(3)], "Big Score": [ID(1)], "Unexpected Windfall": [ID(2)], "Goblin Instigator": [ID(3)], "Maybe Maker": [ID(1)] };
    const asked: string[][] = [];
    restore = fakeServices((_m, url, body) => {
      if (!url.includes("/cards/collection")) return undefined;
      if (body.identifiers[0]?.id) {
        asked.push(body.identifiers.map((i: { id: string }) => i.id));
        return { data: body.identifiers.map((i: { id: string }) => TOKENS[i.id]).filter(Boolean) };
      }
      return { data: body.identifiers.map((i: { name: string }) => ({
        id: `card-${i.name}`, name: i.name, type_line: "Sorcery", oracle_text: "", legalities: { commander: "legal" }, prices: {},
        all_parts: [{ id: `card-${i.name}`, component: "combo_piece", name: i.name }, ...(parts[i.name] ?? []).map((id) => ({ id, component: "token", name: TOKENS[id].name }))],
      })) };
    }).restore;
    svc.importText("Commander\n1 Krenko, Mob Boss\nDeck\n1 Big Score\n1 Unexpected Windfall\n1 Goblin Instigator\n1 Plain Spell\nMaybeboard\n1 Maybe Maker\n", "Tok", { force: true });
    const r = await svc.deckTokens("tok");
    assert.equal(r.count, 2);
    assert.deepEqual(r.tokens.map((t) => [t.name, t.from]), [
      ["Goblin", ["Goblin Instigator", "Krenko, Mob Boss"]],
      ["Treasure", ["Big Score", "Unexpected Windfall"]], // two printings of Treasure, one entry
    ]);
    assert.deepEqual({ pt: `${r.tokens[0].power}/${r.tokens[0].toughness}`, image: r.tokens[0].image, type: r.tokens[0].type_line }, { pt: "1/1", image: "img:goblin", type: "Token Creature — Goblin" });
    assert.equal(asked.length, 1); // one batched request for the token cards
    assert.deepEqual((await svc.deckTokens("tok", { maybe: true })).tokens.find((t) => t.name === "Treasure")!.from, ["Big Score", "Maybe Maker", "Unexpected Windfall"]);
    assert.equal(asked.length, 1); // tokens are cached by id
    assert.deepEqual((await svc.getDeck("tok", { with_cards: true })).cards!["Big Score"].tokens, [{ id: ID(1), name: "Treasure" }]);
  });

  test("slugs: emoji-only names and different names that slugify the same", async () => {
    assert.equal(slugify("Krenko Goblins"), "krenko-goblins");
    assert.equal(slugify("🕊️"), "1f54a"); // the variation selector is dropped
    assert.equal(slugify("🦦"), "1f9a6");
    assert.equal(slugify("!!!"), "deck");
    assert.equal(slugify("Arna Kennerüd"), "arna-kennerud"); // accents dropped, not turned into dashes
    assert.equal(slugify("Lord of the Nazgûl"), "lord-of-the-nazgul");
    assert.equal(svc.importText("Deck\n1 Mountain\n", "🕊️").slug, "1f54a");
    assert.equal(svc.importText("Deck\n1 Mountain\n", "🦦").slug, "1f9a6");
    assert.equal(svc.importText("Deck\n1 Mountain\n", "Otters!").slug, "otters");
    assert.equal(svc.importText("Deck\n1 Mountain\n", "otters?").slug, "otters-2");
    assert.equal((await svc.createDeck("OTTERS", { format: "standard" })).slug, "otters-3");
    assert.throws(() => svc.importText("Deck\n1 Mountain\n", "Otters!"), BadRequest); // same name: a re-import
    assert.throws(() => svc.importText("Deck\n1 Mountain\n", "otters?"), BadRequest); // found at otters-2
    assert.throws(() => svc.importText("Deck\n1 Mountain\n", "New", { slug: "otters" }), BadRequest); // explicit slug kept
    assert.equal(svc.importText("Deck\n2 Mountain\n", "Otters!", { force: true }).slug, "otters");
  });

  test("mana analysis settings: saved, merged, validated, used", async () => {
    svc.importText("Deck\n1 Skullclamp\n1 Sol Ring\n38 Mountain\n", "Mbs", { format: "standard", force: true });
    svc.setManabaseSettings("mbs", { discounts: { skullclamp: 1 }, free_mulligan: true });
    svc.setManabaseSettings("mbs", { ignore: ["sol ring"] });
    assert.deepEqual((await svc.getDeck("mbs")).manabase, { discounts: { Skullclamp: 1 }, free_mulligan: true, ignore: ["Sol Ring"] });
    assert.throws(() => svc.setManabaseSettings("mbs", { discounts: { "Black Lotus": 2 } }), BadRequest);
    const r = await svc.manabase("mbs", { sims: 300, variants: false });
    assert.equal(r.settings.free_mulligan, true);
    assert.deepEqual(r.settings.discounts, { Skullclamp: 1 });
    assert.ok(!r.spells.some((x) => x.name === "Sol Ring"));
    assert.equal((await svc.manabase("mbs", { sims: 300, variants: false, free_mulligan: false })).settings.free_mulligan, false); // override
    svc.setManabaseSettings("mbs", { discounts: { Skullclamp: 0 }, ignore: [] });
    assert.deepEqual((await svc.getDeck("mbs")).manabase, { free_mulligan: true });
    svc.setManabaseSettings("mbs", { clear: true });
    assert.equal((await svc.getDeck("mbs")).manabase, undefined);
    // the MCP schema accepts a name -> number map
    assert.deepEqual(validate(TOOLS.find((t) => t.name === "set_manabase_settings")!.inputSchema, { deck: "mbs", discounts: { "The Great Henge": 4 } }).errors, []);
    assert.ok(validate(TOOLS.find((t) => t.name === "set_manabase_settings")!.inputSchema, { deck: "mbs", discounts: { x: "lots" } }).errors.length);
  });

  test("analyze: vintage restricted list", async () => {
    svc.importText("Deck\n2 Sol Ring\n58 Mountain\n", "Vin", { force: true });
    svc.setFormat("vin", "vintage");
    const a = await svc.analyze("vin");
    assert.ok(a.issues.includes("Restricted (max 1): 2x Sol Ring"), a.issues.join("; "));
    assert.ok(!a.issues.some((i) => i.startsWith("Deck has")));
  });

  test("format changes: commanders, create, text export", async () => {
    await svc.createDeck("Fmt", { commanders: ["Krenko, Mob Boss"], force: true });
    await assert.rejects(svc.createDeck("Std", { format: "standard", commanders: ["Krenko, Mob Boss"], force: true }), BadRequest);
    await assert.rejects(svc.createDeck("Std", { format: "standard", from_average: true, force: true }), BadRequest);
    await assert.rejects(svc.createDeck("Bad", { format: "not-a-format", force: true }), BadRequest);
    const r = svc.setFormat("fmt", "Standard");
    assert.equal(r.format, "standard");
    assert.deepEqual(r.commanders, []);
    const d = await svc.getDeck("fmt");
    assert.equal(d.boards.mainboard["Krenko, Mob Boss"], 1);
    assert.equal(d.format_rules.label, "Standard");
    await assert.rejects(svc.setCommanders("fmt", ["Krenko, Mob Boss"]), BadRequest);
    assert.ok(svc.deckText("fmt").startsWith("Deck\n"));
    assert.ok(svc.listFormats().some((f) => f.id === "pauper"));
  });

  test("score explains itself", () => {
    const base = { name: "X", sources: ["commander", "commander:tokens"], lists: new Set(["newcards"]), synergy: 0.5, inclusion: 0.4, trend_zscore: 3, num_decks: 10 };
    const [sc, why] = score(base);
    assert.equal(sc, 0.5 + 0.24 + 0.15 + 0.13);
    assert.deepEqual(why, ["synergy +0.50", "in 40% of decks", "on 1 theme page(s)", "hot/new on EDHREC (trend z=3.0)"]);
    const [sc2, why2] = score({ ...base, sources: ["scryfall:x"], lists: new Set(), synergy: null, inclusion: null, trend_zscore: null, edhrec_rank: 1 });
    assert.equal(sc2, 0.4);
    assert.deepEqual(why2, ["matches search", "global EDHREC rank #1"]);
  });
});

describe("tool registry", () => {
  test("40 tools, unique names, valid object schemas", () => {
    assert.equal(TOOLS.length, 40);
    assert.equal(new Set(TOOLS.map((t) => t.name)).size, 40);
    for (const t of TOOLS) {
      assert.equal(t.inputSchema.type, "object", t.name);
      assert.ok(t.description.length > 20, t.name);
      for (const r of t.inputSchema.required ?? []) assert.ok(r in (t.inputSchema.properties ?? {}), `${t.name}.${r}`);
    }
  });

  test("validation: required, types, enums, unknown fields, nulls", () => {
    const sch = s.object({ deck: s.string(), board: s.enum(["mainboard", "maybeboard"]), n: s.integer("", { minimum: 1 }), names: s.array(s.string()) }, ["deck"]);
    assert.deepEqual(validate(sch, { deck: "x", board: null }).errors, []);
    assert.deepEqual(validate(sch, {}).errors, ["input.deck is required"]);
    assert.deepEqual(validate(sch, { deck: "x", board: "side" }).errors, ["input.board must be one of: mainboard, maybeboard"]);
    assert.deepEqual(validate(sch, { deck: "x", n: 1.5 }).errors, ["input.n must be a whole number"]);
    assert.deepEqual(validate(sch, { deck: "x", n: 0 }).errors, ["input.n must be >= 1"]);
    assert.deepEqual(validate(sch, { deck: "x", names: ["a", 2] }).errors, ["input.names[1] must be a string"]);
    assert.match(validate(sch, { deck: "x", bogus: 1 }).errors[0], /bogus is not a known field/);
  });

  test("callTool runs tools and maps failures to error results", async () => {
    let r = await callTool("create_deck", { name: "Tool Deck", commanders: ["Krenko, Mob Boss"], notes: "plan" });
    assert.equal(r.ok, true);
    r = await callTool("add_cards", { deck: "tool-deck", names: ["Skullclamp"], board: "maybeboard", reason: "test" });
    assert.deepEqual((r.data as any).added, ["Skullclamp"]);
    r = await callTool("deck_text", { deck: "tool-deck" });
    assert.match((r.data as any).text, /Maybeboard\n1 Skullclamp/);
    assert.deepEqual(await callTool("get_deck", { deck: "missing" }), { ok: false, data: { error: "not_found", message: (await callTool("get_deck", { deck: "missing" }) as any).data.message } });
    assert.equal(((await callTool("add_cards", { deck: "tool-deck" })).data as any).error, "invalid_arguments");
    assert.equal(((await callTool("add_cards", { deck: "tool-deck", names: ["x"], board: "side" })).data as any).error, "invalid_arguments");
    assert.equal(((await callTool("recommend_cards", { roles: ["flying"] })).data as any).error, "invalid_arguments");
    assert.equal(((await callTool("nope", {})).data as any).error, "unknown_tool");
    assert.equal(((await callTool("delete_block", { deck: "tool-deck", name: "nothing" })).data as any).error, "not_found");
  });
});

describe("python-compatible number formatting", async () => {
  const { pyFixed } = await import("../src/recommend.ts");
  test("ties round to even like Python; everything else like toFixed", () => {
    assert.equal(pyFixed(0.385 * 100, 0), "38"); // Python: format(0.385, '.0%') == '38%'
    assert.equal(pyFixed(39.5, 0), "40");
    assert.equal(pyFixed(0.125, 2), "0.12");
    assert.equal(pyFixed(0.375, 2), "0.38");
    assert.equal(pyFixed(0.384, 2), "0.38");
    assert.equal(pyFixed(-0.125, 2), "-0.12");
    assert.equal(pyFixed(2.25, 1), "2.2");
    assert.equal(pyFixed(0.1 + 0.2, 1), "0.3");
    assert.equal(pyFixed(-0.001, 2), "-0.00");
  });
});
