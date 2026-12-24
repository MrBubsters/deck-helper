import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { boardLabel, cardTotals, entriesInRange, historyDays, isCardChange, widerRange, type HistoryRange } from "../../src/historyView.ts";

const entry = (at: string, action: string, cards: string[], board = "mainboard", reason = "") => ({ at, action, cards, board, reason });

describe("history view", () => {
  const log = [
    entry("2026-12-20T10:00:00", "import", [], "all", "imported from text"),
    entry("2026-12-20T10:01:00", "add", ["Sol Ring"], "mainboard", "added in web editor"),
    entry("2026-12-20T10:02:00", "add", ["Island"], "mainboard", "added in web editor"),
    entry("2026-12-20T10:03:00", "blocks", ["ramp"], "blocks", "edited block"),
    entry("2026-12-20T10:04:00", "add", ["Island"], "mainboard", "added in web editor"),
    entry("2026-12-20T10:05:00", "blocks", ["ramp"], "blocks", "edited block"),
    entry("2026-12-21T09:00:00", "blocks", ["ramp"], "blocks", "edited block"),
    entry("2026-12-21T09:01:00", "blocks", ["draw"], "blocks", "edited block"),
    entry("2026-12-21T09:30:00", "remove", ["Opt"], "mainboard", "too slow"),
    entry("2026-12-21T09:31:00", "move", ["Ponder"], "mainboard->maybeboard", ""),
  ];

  test("card changes only: block edits are left out and adds around them merge", () => {
    const days = historyDays(log, "cards");
    assert.deepEqual(days.map((d) => d.day), ["2026-12-21", "2026-12-20"]);
    assert.deepEqual(days[0].items.map((i) => i.action), ["move", "remove"]); // newest first
    const adds = days[1].items[0];
    assert.equal(adds.action, "add");
    assert.deepEqual(adds.cards, [{ name: "Sol Ring", qty: 1 }, { name: "Island", qty: 2 }]);
    assert.equal(adds.times, 3);
    assert.equal(adds.at, "2026-12-20T10:04:00");
    assert.equal(days[1].items[1].action, "import");
  });

  test("everything: a repeated edit is counted, different ones stay apart", () => {
    const days = historyDays(log, "all");
    assert.deepEqual(days[0].items.map((i) => [i.action, i.cards.map((c) => c.name).join(), i.times]),
      [["move", "Ponder", 1], ["remove", "Opt", 1], ["blocks", "draw", 1], ["blocks", "ramp", 1]]);
    // In between other changes nothing merges: adds and block edits alternate.
    assert.deepEqual(days[1].items.map((i) => i.action), ["blocks", "add", "blocks", "add", "import"]);
  });

  test("merging needs the same board and reason, the same day and a short gap", () => {
    const apart = historyDays([
      entry("2026-12-20T10:00:00", "add", ["A"], "mainboard", "x"),
      entry("2026-12-20T10:01:00", "add", ["B"], "maybeboard", "x"),
      entry("2026-12-20T10:02:00", "add", ["C"], "maybeboard", "y"),
      entry("2026-12-20T10:30:00", "add", ["D"], "maybeboard", "y"),
      entry("2026-12-20T23:59:00", "blocks", ["ramp"], "blocks", "edited block"),
      entry("2026-12-21T00:01:00", "blocks", ["ramp"], "blocks", "edited block"),
    ]);
    assert.deepEqual(apart.flatMap((d) => d.items.map((i) => i.times)), [1, 1, 1, 1, 1, 1]);
    const together = historyDays([
      entry("2026-12-20T10:00:00", "blocks", ["ramp"], "blocks", "edited block"),
      entry("2026-12-20T10:01:00", "blocks", ["ramp"], "blocks", "edited block"),
    ]);
    assert.equal(together[0].items.length, 1);
    assert.equal(together[0].items[0].times, 2);
    assert.deepEqual(together[0].items[0].cards, [{ name: "ramp", qty: 1 }]);
  });

  test("a clock that steps back keeps the log's order and never repeats a day", () => {
    const days = historyDays([
      entry("2026-12-23T23:59:00", "add", ["A"]),
      entry("2026-12-24T00:00:12", "move", ["B"], "mainboard->maybeboard"),
      entry("2026-12-23T22:15:02", "remove", ["C"]), // written later, by a site in another time zone
    ]);
    assert.deepEqual(days.map((d) => [d.day, d.items.map((i) => i.action)]), [["2026-12-24", ["remove", "move"]], ["2026-12-23", ["add"]]]);
  });

  test("totals count copies; labels name the boards", () => {
    assert.deepEqual(cardTotals(log), { added: 3, removed: 1, moved: 1 });
    assert.ok(isCardChange({ action: "set-commander" }) && !isCardChange({ action: "blocks" }));
    assert.equal(boardLabel("mainboard->maybeboard"), "main deck → maybeboard");
    assert.equal(boardLabel("all"), "");
  });

  test("ranges: the last month, 3 months, 6 months or everything", () => {
    const old = [
      entry("2026-05-01T10:00:00", "import", [], "all"),
      entry("2026-08-10T10:00:00", "add", ["A"]),
      entry("2026-10-20T10:00:00", "add", ["B"]),
      entry("2026-12-20T10:00:00", "add", ["C"]),
    ];
    const now = new Date("2026-12-24T12:00:00");
    const cards = (range: HistoryRange) => entriesInRange(old, range, now).map((e) => e.cards.join() || e.action);
    assert.deepEqual(cards("1m"), ["C"]);
    assert.deepEqual(cards("3m"), ["B", "C"]);
    assert.deepEqual(cards("6m"), ["A", "B", "C"]);
    assert.deepEqual(cards("all"), ["import", "A", "B", "C"]);
    assert.deepEqual(entriesInRange(old.slice(0, 1), "1m", now), []);
    assert.deepEqual([widerRange("1m"), widerRange("6m"), widerRange("all")], ["3m", "all", null]);
  });
});
