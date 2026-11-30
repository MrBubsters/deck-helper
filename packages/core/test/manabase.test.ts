import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { analyzeManabase, canPay, parseCost } from "../src/manabase.ts";

type C = { name: string; type_line: string; oracle_text: string; mana_cost: string; cmc: number; produced_mana: string[]; layout: string; color_identity: string[] };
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
    assert.equal(knight.avg_delay, 4); // capped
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
