import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { markSymbols, overlapColumns, overlapRows, sharedCounts } from "../../src/blockOverlap.ts";

const BLOCKS = [
  { name: "ramp", cards: ["Sol Ring", "Gilded Goose", "Selvala", "Elvish Harbinger"] },
  { name: "draw", cards: ["Selvala", "The One Ring", "Rhystic Study"] },
  { name: "protection", cards: ["The One Ring", "Heroic Intervention"] },
  { name: "tutor", cards: ["Elvish Harbinger", "Selvala"] },
  { name: "win con", cards: [] },
];

describe("block overlap", () => {
  test("lists only cards in two or more blocks, most blocks first, same blocks together", () => {
    assert.deepEqual(overlapRows(BLOCKS), [
      { name: "Selvala", blocks: ["ramp", "draw", "tutor"] },
      { name: "Elvish Harbinger", blocks: ["ramp", "tutor"] },
      { name: "The One Ring", blocks: ["draw", "protection"] },
    ]);
  });

  test("a focused block keeps only its own cards", () => {
    assert.deepEqual(overlapRows(BLOCKS, "draw").map((r) => r.name), ["Selvala", "The One Ring"]);
    assert.deepEqual(overlapRows(BLOCKS, "win con"), []);
  });

  test("a card listed twice in one block is not an overlap", () => {
    assert.deepEqual(overlapRows([{ name: "ramp", cards: ["Sol Ring", "Sol Ring"] }, { name: "draw", cards: [] }]), []);
  });

  test("shared counts say how many overlapping cards each block has", () => {
    assert.deepEqual(sharedCounts(overlapRows(BLOCKS)), { ramp: 2, draw: 2, tutor: 2, protection: 1 });
  });
});

describe("block overlap columns", () => {
  test("blocks with the most shared cards come first; ties keep deck order; blocks sharing nothing are left out", () => {
    const blocks = [
      { name: "win con", cards: ["Exsanguinate"] },
      { name: "protection", cards: ["The One Ring", "Heroic Intervention"] },
      { name: "ramp", cards: ["Selvala", "Elvish Harbinger"] },
      { name: "draw", cards: ["Selvala", "The One Ring", "Elvish Harbinger"] },
    ];
    const { columns, unshared, shared } = overlapColumns(blocks);
    assert.deepEqual(columns.map((b) => b.name), ["draw", "ramp", "protection"]);
    assert.deepEqual(unshared, ["win con"]);
    assert.deepEqual(shared, { draw: 3, ramp: 2, protection: 1 });
    // Rows built from the columns list each card's blocks in column order.
    assert.deepEqual(overlapRows(columns)[0], { name: "Elvish Harbinger", blocks: ["draw", "ramp"] });
  });
});

describe("overlap mark symbols", () => {
  test("each colored symbol of the cost once, in cost order", () => {
    assert.deepEqual(markSymbols("{2}{G}{W}"), ["G", "W"]);
    assert.deepEqual(markSymbols("{1}{G}{G}"), ["G"]);
    assert.deepEqual(markSymbols("{W/B}{W/B}{G/P}"), ["W/B", "G/P"]);
  });
  test("a cost with no colored symbol gives the colorless symbol, never a number", () => {
    assert.deepEqual(markSymbols("{4}"), ["C"]);
    assert.deepEqual(markSymbols("{0}"), ["C"]);
    assert.deepEqual(markSymbols("{X}{X}"), ["C"]);
    assert.deepEqual(markSymbols("{C}{C}"), ["C"]);
  });
  test("only the front face counts, and no cost gives nothing", () => {
    assert.deepEqual(markSymbols("{1}{B}{B} // {3}{G}"), ["B"]);
    assert.deepEqual(markSymbols(""), []);
    assert.deepEqual(markSymbols(null), []);
  });
});
