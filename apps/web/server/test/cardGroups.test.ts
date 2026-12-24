import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { colorGroup, groupCards, subtypes } from "../../src/cardGroups.ts";
import type { Card, Deck } from "../../src/types.ts";

const card = (name: string, o: Partial<Card>): Card => ({ name, cmc: 0, colors: [], type_line: "", rarity: "common", usd: null, layout: "normal", ...o }) as Card;
const CARDS: Record<string, Card> = {
  "Sol Ring": card("Sol Ring", { cmc: 1, type_line: "Artifact", rarity: "uncommon", usd: 1.5 }),
  "Llanowar Elves": card("Llanowar Elves", { cmc: 1, colors: ["G"], type_line: "Creature — Elf Druid", usd: 0.25 }),
  "Elvish Archdruid": card("Elvish Archdruid", { cmc: 3, colors: ["G"], type_line: "Creature — Elf Druid", rarity: "rare", usd: 0.6 }),
  "Counterspell": card("Counterspell", { cmc: 2, colors: ["U"], type_line: "Instant", rarity: "uncommon", usd: 1 }),
  "Kenrith, the Returned King": card("Kenrith, the Returned King", { cmc: 5, colors: ["R"], type_line: "Legendary Creature — Human Noble", rarity: "mythic", usd: 2 }),
  "Nicol Bolas, the Ravager": card("Nicol Bolas, the Ravager", { cmc: 4, colors: ["U", "B", "R"], type_line: "Legendary Creature — Elder Dragon // Legendary Planeswalker — Nicol Bolas", rarity: "mythic", usd: 9 }),
  "Ulamog, the Ceaseless Hunger": card("Ulamog, the Ceaseless Hunger", { cmc: 10, type_line: "Legendary Creature — Eldrazi", rarity: "mythic", usd: 20 }),
  "Forest": card("Forest", { type_line: "Basic Land — Forest" }),
  "Command Tower": card("Command Tower", { type_line: "Land" }),
  "Agadeem's Awakening": card("Agadeem's Awakening", { cmc: 3, colors: ["B"], type_line: "Sorcery // Land", layout: "modal_dfc", rarity: "mythic", usd: 5 }),
};
const deck = (main: string[], extra: Partial<Deck> = {}): Deck =>
  ({ boards: { mainboard: Object.fromEntries(main.map((n) => [n, n === "Forest" ? 10 : 1])), maybeboard: { Counterspell: 1 }, sideboard: {} }, cards: CARDS, blocks: [], ...extra }) as unknown as Deck;
const ALL = Object.keys(CARDS);
const shape = (gs: ReturnType<typeof groupCards>) => gs.map((g) => [g.type, g.entries.map((e) => e.name)]);

describe("card groups", () => {
  test("type: TYPE_ORDER, MDFC spell // land under both, ordered by mana value then name", () => {
    const gs = groupCards(deck(ALL), "mainboard", "type", "cmc");
    assert.deepEqual(gs.map((g) => g.type), ["Creature", "Instant", "Sorcery", "Artifact", "Land"]);
    assert.deepEqual(gs[0].entries.map((e) => e.name), ["Llanowar Elves", "Elvish Archdruid", "Nicol Bolas, the Ravager", "Kenrith, the Returned King", "Ulamog, the Ceaseless Hunger"]);
    assert.deepEqual(gs.at(-1)!.entries.map((e) => [e.name, e.also]), [["Command Tower", undefined], ["Forest", undefined], ["Agadeem's Awakening", "Sorcery"]]);
  });

  test("mana value: 0-6, 7+, lands apart", () => {
    assert.deepEqual(shape(groupCards(deck(ALL), "mainboard", "cmc", "name")), [
      ["1", ["Llanowar Elves", "Sol Ring"]],
      ["2", ["Counterspell"]],
      ["3", ["Agadeem's Awakening", "Elvish Archdruid"]],
      ["4", ["Nicol Bolas, the Ravager"]],
      ["5", ["Kenrith, the Returned King"]],
      ["7+", ["Ulamog, the Ceaseless Hunger"]],
      ["Land", ["Command Tower", "Forest"]],
    ]);
  });

  test("color: WUBRG, Multicolor, Colorless, Land", () => {
    assert.deepEqual(groupCards(deck(ALL), "mainboard", "color", "cmc").map((g) => g.type), ["Blue", "Black", "Red", "Green", "Multicolor", "Colorless", "Land"]);
    assert.equal(colorGroup(CARDS["Nicol Bolas, the Ravager"]), "Multicolor");
    assert.equal(colorGroup(CARDS.Forest), "Land");
  });

  test("subtype: first subtype of the front face, biggest groups first, catch-alls last", () => {
    assert.deepEqual(subtypes(CARDS["Llanowar Elves"]), ["Elf", "Druid"]);
    assert.deepEqual(subtypes(CARDS["Nicol Bolas, the Ravager"]), ["Elder", "Dragon"]);
    assert.deepEqual(subtypes(CARDS.Counterspell), []);
    assert.deepEqual(groupCards(deck(ALL), "mainboard", "subtype", "name").map((g) => g.type), ["Forest", "Elf", "Elder", "Eldrazi", "Human", "No subtype", "Land (no subtype)"]);
    // A card joins the board's most common of its subtypes: with two Wizards, the Human Wizard is a Wizard.
    const wiz = { ...CARDS, "Human Wizard": card("Human Wizard", { type_line: "Creature — Human Wizard" }), "Merfolk Wizard": card("Merfolk Wizard", { type_line: "Creature — Merfolk Wizard" }) };
    const d = { ...deck(["Human Wizard", "Merfolk Wizard", "Llanowar Elves"]), cards: wiz } as Deck;
    assert.deepEqual(shape(groupCards(d, "mainboard", "subtype", "name")), [["Wizard", ["Human Wizard", "Merfolk Wizard"]], ["Elf", ["Llanowar Elves"]]]);
  });

  test("rarity groups and none", () => {
    assert.deepEqual(groupCards(deck(ALL), "mainboard", "rarity", "name").map((g) => g.type), ["Mythic", "Rare", "Uncommon", "Common"]);
    const none = groupCards(deck(ALL), "mainboard", "none", "name");
    assert.equal(none.length, 1);
    assert.equal(none[0].entries.length, ALL.length);
    assert.deepEqual(groupCards(deck([]), "mainboard", "none", "name"), []);
  });

  test("sorts: price high first, color WUBRG then multi then colorless then lands, rarity, type", () => {
    const order = (sortBy: Parameters<typeof groupCards>[3]) => groupCards(deck(ALL), "mainboard", "none", sortBy)[0].entries.map((e) => e.name);
    assert.deepEqual(order("price").slice(0, 3), ["Ulamog, the Ceaseless Hunger", "Nicol Bolas, the Ravager", "Agadeem's Awakening"]);
    assert.deepEqual(order("price").slice(-2), ["Command Tower", "Forest"]); // no price: last
    assert.deepEqual(order("color"), [
      "Counterspell", "Agadeem's Awakening", "Kenrith, the Returned King", "Llanowar Elves", "Elvish Archdruid",
      "Nicol Bolas, the Ravager", "Sol Ring", "Ulamog, the Ceaseless Hunger", "Command Tower", "Forest",
    ]);
    assert.deepEqual(order("rarity").slice(0, 4), ["Agadeem's Awakening", "Nicol Bolas, the Ravager", "Kenrith, the Returned King", "Ulamog, the Ceaseless Hunger"]);
    const withSets = { ...CARDS, "Sol Ring": { ...CARDS["Sol Ring"], set: "c21" }, "Counterspell": { ...CARDS.Counterspell, set: "mh2" }, "Llanowar Elves": { ...CARDS["Llanowar Elves"], set: "c21" } };
    const bySet = groupCards(deck(["Sol Ring", "Counterspell", "Llanowar Elves", "Forest"], { cards: withSets } as Partial<Deck>), "mainboard", "none", "set")[0].entries.map((e) => e.name);
    assert.deepEqual(bySet, ["Llanowar Elves", "Sol Ring", "Counterspell", "Forest"]); // set code, then name; no set last
    assert.deepEqual(shape(groupCards(deck(["Sol Ring", "Counterspell", "Llanowar Elves", "Forest"], { cards: withSets } as Partial<Deck>), "mainboard", "set", "name")), [["C21", ["Llanowar Elves", "Sol Ring"]], ["MH2", ["Counterspell"]], ["Unknown", ["Forest"]]]);
    assert.deepEqual(order("type").slice(0, 2), ["Llanowar Elves", "Elvish Archdruid"]);
    assert.deepEqual(order("type").at(-1), "Forest");
  });

  test("block grouping applies to the mainboard only; other boards fall back to type", () => {
    const d = deck(["Sol Ring", "Llanowar Elves", "Forest"], { blocks: [{ name: "Ramp", cards: ["Sol Ring", "Llanowar Elves"] }, { name: "Empty", cards: [], suggested: true }] } as unknown as Partial<Deck>);
    assert.deepEqual(shape(groupCards(d, "mainboard", "block", "price")), [["Ramp", ["Sol Ring", "Llanowar Elves"]], ["Empty (suggested)", []], ["Untagged", ["Forest"]]]);
    assert.equal(groupCards(d, "mainboard", "block", "name")[0].block, "Ramp");
    assert.deepEqual(shape(groupCards(d, "maybeboard", "block", "name")), [["Instant", ["Counterspell"]]]);
  });
});
