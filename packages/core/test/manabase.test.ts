import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { analyzeManabase, canPay, costReducer, discounted, parseCost } from "../src/manabase.ts";

type C = { name: string; type_line: string; oracle_text: string; mana_cost: string; cmc: number; produced_mana: string[]; layout: string; color_identity: string[]; keywords?: string[] };
const card = (name: string, type_line: string, mana_cost = "", produced_mana: string[] = [], oracle_text = "", layout = "normal"): C =>
  ({ name, type_line, oracle_text, mana_cost, cmc: 0, produced_mana, layout, color_identity: [] });
const basic = (name: string, c: string) => card(name, `Basic Land — ${name}`, "", [c]);

const CARDS: Record<string, C> = {
  Mountain: basic("Mountain", "R"),
  Plains: basic("Plains", "W"),
  Wastes: card("Wastes", "Basic Land", "", ["C"]),
  Bolt: card("Bolt", "Instant", "{R}"),
  Bear: card("Bear", "Creature", "{1}{R}"),
  Angel: card("Angel", "Creature", "{2}{W}{W}"),
  Knight: card("Knight", "Creature", "{2}{W}"),
  Ogre: card("Ogre", "Creature", "{3}{R}"),
  Rock: card("Rock", "Artifact", "{1}", ["C"], "{T}: Add {C}{C}."),
  Wilds: card("Wilds", "Land", "", [], "{T}, Sacrifice Wilds: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle."),
  Maze: card("Maze", "Land", "", [], "{T}: Untap target attacking creature."),
  Henge: { ...card("Henge", "Legendary Artifact", "{7}{G}{G}", [], "This spell costs {X} less to cast, where X is the greatest power among creatures you control."), keywords: [] },
  Myr: card("Myr", "Artifact Creature — Myr", "{2}", ["C"], "{T}: Add {C}."),
  Signet: card("Signet", "Artifact", "{2}", ["C"], "{T}: Add {C}."),
  Weaver: card("Weaver", "Enchantment Creature", "{1}{G}", ["G"], "{T}: Add X mana of any one color, where X is the number of enchantments you control."),
  Forest: basic("Forest", "G"),
  Awakening: card("Awakening // Stoneforge", "Instant // Land", "{2}{R} // ", ["R"], "", "modal_dfc"),
};
const deck = (mainboard: Record<string, number>) => ({ format: "standard", commanders: [], boards: { mainboard } });
const opts = { sims: 1500, seed: 7 };

describe("manabase", () => {
  test("costs: generic, pips, hybrid, Phyrexian, X", () => {
    assert.deepEqual(parseCost("{2}{W}{W}"), { generic: 2, pips: [["W"], ["W"]], value: 4 });
    assert.deepEqual(parseCost("{W/U}").pips, [["W", "U"]]);
    assert.equal(parseCost("{B/P}{1}").value, 1);
    assert.equal(parseCost("{X}{R}").value, 4);
    assert.equal(parseCost("{X}{X}{G}").value, 5);
    assert.equal(parseCost("{X}{X}{X}").value, 3);
    assert.equal(parseCost("{1}{G} // ").value, 2); // MDFC: front face only
  });

  test("discounts: generic mana first, then colored pips from the end", () => {
    assert.deepEqual(discounted(parseCost("{3}{G}{G}"), 2), { generic: 1, pips: [["G"], ["G"]], value: 3 });
    assert.deepEqual(discounted(parseCost("{G}{G}{G}"), 2), { generic: 0, pips: [["G"]], value: 1 });
    assert.deepEqual(discounted(parseCost("{1}{W}{U}"), 2), { generic: 0, pips: [["W"]], value: 1 });
    assert.deepEqual(discounted(parseCost("{G}{G}"), 5), { generic: 0, pips: [], value: 0 });
    assert.deepEqual(discounted(parseCost("{2}{G}"), 0), parseCost("{2}{G}"));
    // A card with no generic mana gets easier to cast with a discount.
    const cards = { ...CARDS, Triple: card("Triple", "Creature", "{G}{G}{G}"), Bear: card("Bear", "Creature", "{1}{G}") };
    const d = deck({ Forest: 10, Mountain: 10, Triple: 1, Bear: 19 });
    const full = analyzeManabase(d, cards, opts).spells.find((s) => s.name === "Triple")!;
    const cheap = analyzeManabase(d, cards, { ...opts, discounts: { Triple: 2 } }).spells.find((s) => s.name === "Triple")!;
    assert.equal(cheap.turn, 1);
    assert.ok(cheap.cast_rate > full.cast_rate);
  });

  test("paying: pips are matched to sources", () => {
    assert.ok(canPay([["W", "U"], ["W"]], parseCost("{W}{U}")));
    assert.ok(!canPay([["W"], ["W"]], parseCost("{W}{U}")));
    assert.ok(!canPay([["R"]], parseCost("{1}{R}")));
  });

  test("mono-color deck casts nearly everything on curve", () => {
    const r = analyzeManabase(deck({ Mountain: 24, Bolt: 18, Bear: 18 }), CARDS, opts);
    assert.equal(r.lands, 24);
    assert.equal(r.sources.R, 24);
    assert.ok(r.cast_rate > 0.9, String(r.cast_rate));
    assert.equal(r.rating, "strong");
  });

  test("a color with no sources can't be cast, and +1 of that basic helps most", () => {
    const r = analyzeManabase(deck({ Mountain: 24, Bolt: 30, Knight: 6 }), CARDS, opts);
    const knight = r.spells.find((s) => s.name === "Knight")!;
    assert.equal(knight.cast_rate, 0);
    assert.equal(knight.avg_delay, 12); // never castable: counted as cast on turn 15
    assert.equal(r.spells[0].name, "Knight"); // worst first
    assert.equal(r.by_color.W.sources, 0);
    assert.equal(r.variants[0].add, "Plains");
    assert.ok(r.variants[0].cast_rate_delta > 0);
  });

  test("mana rocks help expensive spells; results are reproducible", () => {
    const without = analyzeManabase(deck({ Mountain: 17, Ogre: 30, Bolt: 13 }), CARDS, opts);
    const withRocks = analyzeManabase(deck({ Mountain: 17, Ogre: 30, Bolt: 5, Rock: 8 }), CARDS, opts);
    const ogre = (r: typeof without) => r.spells.find((s) => s.name === "Ogre")!.cast_rate;
    assert.ok(ogre(withRocks) > ogre(without) + 0.05, `${ogre(withRocks)} vs ${ogre(without)}`);
    assert.deepEqual(withRocks.ramp, [{ name: "Rock", qty: 8, kind: "rock_or_dork" }]);
    assert.deepEqual(analyzeManabase(deck({ Mountain: 17, Ogre: 30, Bolt: 13 }), CARDS, opts), without);
  });

  test("fetches find the deck's basics; utility lands and MDFC lands", () => {
    const r = analyzeManabase(deck({ Mountain: 10, Plains: 6, Wilds: 4, Maze: 1, Awakening: 3, Bolt: 30, Angel: 6 }), CARDS, opts);
    assert.equal(r.lands, 24); // 10 + 6 + 4 + 1 + 3 MDFC
    assert.equal(r.sources.W, 10); // Plains + Wilds
    assert.equal(r.sources.R, 17); // Mountain + Wilds + Awakening
    assert.ok(r.notes.some((n) => n.startsWith("1 land(s) make no colored mana")));
    assert.ok(!r.spells.some((s) => s.name.startsWith("Awakening"))); // counted as a land, not a spell
  });

  test("cost reductions: detected, discounted, ignored", () => {
    assert.equal(costReducer(CARDS.Henge)?.suggested, null);
    assert.equal(costReducer(card("Gearhulk", "Creature", "{5}", [], "This spell costs {2} less to cast if you control an artifact."))?.suggested, 2);
    assert.equal(costReducer({ ...card("Spell", "Instant", "{4}{U}"), keywords: ["Affinity"] })?.hint, "Affinity");
    assert.equal(costReducer(CARDS.Bear), null);
    const cards = { ...CARDS, Bear: card("Bear", "Creature", "{1}{G}") };
    const d = deck({ Forest: 17, Henge: 1, Bear: 22 });
    const full = analyzeManabase(d, cards, opts);
    assert.deepEqual(full.cost_reducers.map((r) => r.name), ["Henge"]);
    assert.ok(full.notes.some((n) => n.includes("set a discount): Henge")));
    const cheap = analyzeManabase(d, cards, { ...opts, discounts: { henge: 5 } });
    const h = cheap.spells.find((s) => s.name === "Henge")!;
    assert.equal(h.turn, 4);
    assert.equal(h.discount, 5);
    assert.ok(h.cast_rate > full.spells.find((s) => s.name === "Henge")!.cast_rate);
    assert.deepEqual(cheap.settings.discounts, { Henge: 5 });
    const skipped = analyzeManabase(d, cards, { ...opts, ignore: ["Henge"] });
    assert.ok(!skipped.spells.some((s) => s.name === "Henge"));
    assert.deepEqual(skipped.settings.ignore, ["Henge"]);
  });

  test("averages are weighted by mana value", () => {
    // Bolt (MV 1) is always castable; Knight (MV 3, white) never is. Per copy that's 50%; by mana value 25%.
    const r = analyzeManabase(deck({ Mountain: 24, Bolt: 18, Knight: 18 }), { ...CARDS, Knight: card("Knight", "Creature", "{2}{W}") }, opts);
    const bolt = r.spells.find((s) => s.name === "Bolt")!.cast_rate;
    assert.ok(Math.abs(r.cast_rate - (bolt * 1) / 4) < 0.01, `${r.cast_rate} vs ${bolt / 4}`);
  });

  test("ramp: dorks less reliable than rocks; variable-output sources don't count", () => {
    const mk = (extra: string) => analyzeManabase(deck({ Mountain: 16, Ogre: 30, [extra]: 14 }), CARDS, opts).spells.find((s) => s.name === "Ogre")!.cast_rate;
    assert.ok(mk("Signet") > mk("Myr") + 0.02, `${mk("Signet")} vs ${mk("Myr")}`);
    const w = analyzeManabase(deck({ Forest: 24, Weaver: 10, Bear: 26 }), { ...CARDS, Bear: card("Bear", "Creature", "{1}{G}") }, opts);
    assert.deepEqual(w.ramp, []);
  });

  test("free mulligan option; swap variants keep the deck size", () => {
    const d = deck({ Mountain: 17, Bolt: 20, Ogre: 23 });
    const plain = analyzeManabase(d, CARDS, opts);
    assert.equal(plain.settings.free_mulligan, false); // standard: no free mulligan by default
    const free = analyzeManabase(d, CARDS, { ...opts, free_mulligan: true });
    assert.ok(free.cast_rate > plain.cast_rate);
    assert.ok(plain.variants.every((v) => v.cast_rate_delta > 0)); // swapping a spell for a land helps a 17-land deck
  });

  test("commander decks: identity limits 'any color' sources; the commander is judged too", () => {
    const cards = {
      ...CARDS,
      Tower: card("Tower", "Land", "", ["W", "U", "B", "R", "G"]),
      Boss: { ...card("Boss", "Legendary Creature", "{2}{R}{W}"), color_identity: ["R", "W"] },
    };
    const r = analyzeManabase({ format: "commander", commanders: ["Boss"], boards: { mainboard: { Tower: 1, Mountain: 18, Plains: 18, Bolt: 30, Angel: 32 } } }, cards, opts);
    assert.deepEqual(Object.keys(r.sources).sort(), ["R", "W"]);
    assert.equal(r.sources.R, 19);
    assert.equal(r.spells.find((s) => s.name === "Boss")?.commander, true);
  });
});
