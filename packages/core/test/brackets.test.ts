import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bracketFor, type BracketInput } from "../src/brackets.ts";

const input = (over: Partial<BracketInput> = {}): BracketInput => ({ game_changers: [], two_card_combos: [], extra_turns: [], mass_land_denial: [], ...over });
const of = (over: Partial<BracketInput> = {}) => bracketFor(input(over)).bracket;

describe("commander brackets (2026-12-14)", () => {
  test("nothing notable is bracket 2: brackets 1 and 2 have the same limits", () => {
    const b = bracketFor(input());
    assert.equal(b.bracket, 2);
    assert.equal(b.name, "Battlecruiser");
    assert.deepEqual(b.reasons, []);
    assert.equal(b.complete, true);
  });

  test("game changers: up to 3 is bracket 3, up to 6 is bracket 4, more is bracket 5", () => {
    assert.equal(of({ game_changers: ["Rhystic Study"] }), 3);
    assert.equal(of({ game_changers: ["Rhystic Study", "Cyclonic Rift", "Farewell"] }), 3);
    assert.equal(of({ game_changers: ["Rhystic Study", "Cyclonic Rift", "Farewell", "Humility"] }), 4);
    assert.equal(of({ game_changers: ["a", "b", "c", "d", "e", "f"] }), 4);
    assert.equal(of({ game_changers: ["a", "b", "c", "d", "e", "f", "g"] }), 5);
  });

  test("fast mana game changers: none in bracket 3, up to 3 in bracket 4", () => {
    const one = bracketFor(input({ game_changers: ["Mana Vault"] }));
    assert.equal(one.bracket, 4);
    assert.deepEqual(one.fast_mana, ["Mana Vault"]);
    assert.equal(of({ game_changers: ["Mana Vault", "Chrome Mox", "mox opal"] }), 4);
    assert.equal(of({ game_changers: ["Mana Vault", "Chrome Mox", "Mox Opal", "Ancient Tomb"] }), 5);
  });

  test("two-card combos and several extra turn cards need bracket 4; mass land denial needs bracket 5", () => {
    assert.equal(of({ two_card_combos: [["Dramatic Reversal", "Isochron Scepter"]] }), 4);
    assert.equal(of({ extra_turns: ["Time Warp"] }), 2);
    assert.equal(of({ extra_turns: ["Time Warp", "Temporal Manipulation"] }), 4);
    const wipe = bracketFor(input({ mass_land_denial: ["Armageddon"], game_changers: ["Rhystic Study"] }));
    assert.equal(wipe.bracket, 5);
    assert.deepEqual(wipe.reasons.map((r) => r.bracket), [5, 3]); // strongest reason first
    assert.deepEqual(wipe.reasons[0].cards, ["Armageddon"]);
  });

  test("unchecked combos: the answer rests on game changers and says so", () => {
    const b = bracketFor({ game_changers: ["Rhystic Study"], two_card_combos: null, extra_turns: null, mass_land_denial: null });
    assert.equal(b.bracket, 3);
    assert.equal(b.complete, false);
  });
});
