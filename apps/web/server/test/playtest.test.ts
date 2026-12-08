import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as pt from "../../src/playtest.ts";

/** Deterministic rng (mulberry32) so shuffles are repeatable. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const EDH: pt.PlaytestDeck = { commanders: ["Krenko, Mob Boss"], mainboard: { Mountain: 36, "Sol Ring": 1, Skullclamp: 1, "Goblin Matron": 61 }, commander: true };
const total = (g: pt.Game) => pt.ZONES.reduce((n, z) => n + g.zones[z].length, 0);
const names = (cards: pt.PCard[]) => cards.map((c) => c.name);
const pick = (c: pt.PCard) => ({ transformed: c.transformed, faceDown: c.faceDown, tapped: c.tapped });

describe("playtest", () => {
  test("new game: 7 in hand, commander in the command zone, 40 life, every card once", () => {
    const g = pt.newGame(EDH, rng(1));
    assert.equal(g.zones.hand.length, 7);
    assert.equal(g.zones.library.length, 92);
    assert.deepEqual(names(g.zones.command), ["Krenko, Mob Boss"]);
    assert.equal(g.life, 40);
    assert.equal(g.turn, 1);
    const ids = pt.ZONES.flatMap((z) => g.zones[z].map((c) => c.id));
    assert.equal(new Set(ids).size, 100);
    assert.deepEqual(pt.newGame(EDH, rng(1)).zones.hand, g.zones.hand); // same seed, same shuffle
    assert.notDeepEqual(names(pt.newGame(EDH, rng(2)).zones.library), names(g.zones.library));
  });

  test("60-card formats: 20 life, no command zone", () => {
    const g = pt.newGame({ commanders: [], mainboard: { Mountain: 24, Bolt: 36 }, commander: false }, rng(3));
    assert.equal(g.life, 20);
    assert.equal(g.zones.command.length, 0);
    assert.equal(g.zones.library.length, 53);
  });

  test("draw takes from the top and stops at an empty library", () => {
    const g = pt.newGame(EDH, rng(1));
    const topCard = g.zones.library[0];
    const d = pt.draw(g);
    assert.equal(d.zones.hand.at(-1), topCard);
    assert.equal(d.zones.library.length, 91);
    assert.equal(pt.draw(g, 500).zones.library.length, 0);
    assert.equal(pt.draw(g, 500).zones.hand.length, 99);
    const empty = pt.draw(g, 500);
    assert.equal(pt.draw(empty), empty); // nothing to draw: unchanged
    assert.equal(g.zones.library.length, 92); // the original game is untouched
  });

  test("London mulligan: seven again, then cards owed to the bottom (first is free in Commander)", () => {
    let g = pt.mulligan(pt.newGame(EDH, rng(1)), { free: true }, rng(9));
    assert.equal(g.zones.hand.length, 7);
    assert.equal(total(g), 100);
    assert.equal(g.toBottom, 0);
    g = pt.mulligan(g, { free: true }, rng(10));
    assert.equal(g.mulligans, 2);
    assert.equal(g.toBottom, 1);
    const pick = g.zones.hand[3];
    g = pt.move(g, pick.id, "library", "bottom");
    assert.equal(g.toBottom, 0);
    assert.deepEqual(g.zones.library.at(-1), pick);
    assert.equal(g.zones.hand.length, 6);
    assert.equal(pt.mulligan(pt.newGame(EDH, rng(1)), {}, rng(9)).toBottom, 1); // not free
  });

  test("move: play, tap, counters, leave the battlefield, top and bottom of the library", () => {
    let g = pt.newGame(EDH, rng(1));
    const a = g.zones.hand[0], b = g.zones.hand[1];
    g = pt.move(g, a.id, "battlefield");
    assert.equal(pt.zoneOf(g, a.id), "battlefield");
    g = pt.addCounters(pt.toggleTap(g, a.id), a.id, 2);
    assert.deepEqual(g.zones.battlefield[0], { ...a, tapped: true, counters: 2 });
    assert.equal(pt.addCounters(g, a.id, -5).zones.battlefield[0].counters, 0);
    assert.equal(pt.toggleTap(g, b.id), g); // only permanents tap
    g = pt.move(g, a.id, "graveyard");
    assert.deepEqual(g.zones.graveyard, [a]); // untapped, counters gone
    g = pt.move(g, a.id, "library", "top");
    assert.equal(g.zones.library[0].id, a.id);
    g = pt.move(g, a.id, "library", "bottom"); // reorder within the library
    assert.equal(g.zones.library.at(-1)!.id, a.id);
    assert.notEqual(g.zones.library[0].id, a.id);
    assert.equal(total(g), 100);
    assert.equal(pt.move(g, 99999, "exile"), g);
  });

  test("next turn untaps, advances and draws", () => {
    let g = pt.newGame(EDH, rng(1));
    const a = g.zones.hand[0];
    g = pt.toggleTap(pt.move(g, a.id, "battlefield"), a.id);
    g = pt.nextTurn(g);
    assert.equal(g.turn, 2);
    assert.equal(g.zones.battlefield[0].tapped, false);
    assert.equal(g.zones.hand.length, 7); // 7 - 1 played + 1 drawn
  });

  test("tokens live on the battlefield only; copies; commander tax", () => {
    let g = pt.addToken(pt.newGame(EDH, rng(1)), " Treasure ");
    const t = g.zones.battlefield[0];
    assert.deepEqual({ name: t.name, token: t.token }, { name: "Treasure", token: true });
    assert.equal(pt.addToken(g, "  "), g);
    g = pt.copyPermanent(g, t.id);
    assert.deepEqual(names(g.zones.battlefield), ["Treasure", "Treasure"]);
    assert.notEqual(g.zones.battlefield[0].id, g.zones.battlefield[1].id);
    g = pt.move(g, t.id, "graveyard");
    assert.equal(g.zones.graveyard.length, 0); // gone, not in the graveyard
    assert.equal(g.zones.battlefield.length, 1);
    const cmdr = g.zones.command[0];
    g = pt.move(g, cmdr.id, "battlefield");
    g = pt.move(g, cmdr.id, "command");
    g = pt.move(g, cmdr.id, "battlefield");
    assert.equal(g.commanderCasts, 2);
    assert.equal(g.zones.battlefield.find((c) => c.id === cmdr.id)!.commander, true);
  });

  test("shuffle keeps the same cards; mill; life", () => {
    const g = pt.newGame(EDH, rng(1));
    const s = pt.shuffleLibrary(g, rng(5));
    assert.notDeepEqual(s.zones.library.map((c) => c.id), g.zones.library.map((c) => c.id));
    assert.deepEqual(s.zones.library.map((c) => c.id).sort((x, y) => x - y), g.zones.library.map((c) => c.id).sort((x, y) => x - y));
    const m = pt.mill(g, 3);
    assert.deepEqual(m.zones.graveyard, g.zones.library.slice(0, 3));
    assert.equal(pt.changeLife(pt.changeLife(g, -3), 1).life, 38);
  });

  test("free-form battlefield: positions, restacking, send to back", () => {
    let g = pt.newGame(EDH, rng(1));
    const [a, b, c] = g.zones.hand;
    g = pt.move(g, a.id, "battlefield", "top", { x: 0.25, y: 0.5 });
    g = pt.move(g, b.id, "battlefield", "top", { x: 2, y: -1 }); // clamped to the table
    g = pt.move(g, c.id, "battlefield");
    assert.deepEqual(g.zones.battlefield.map((k) => [k.id, k.x, k.y]), [[a.id, 0.25, 0.5], [b.id, 1, 0], [c.id, 0, 0]]);
    // Dragging a permanent repositions it and brings it to the front; tapped state and counters stay.
    g = pt.addCounters(pt.toggleTap(g, a.id), a.id, 1);
    g = pt.move(g, a.id, "battlefield", "top", { x: 0.9, y: 0.9 });
    assert.deepEqual(g.zones.battlefield.map((k) => k.id), [b.id, c.id, a.id]);
    assert.deepEqual(g.zones.battlefield[2], { ...a, tapped: true, counters: 1, x: 0.9, y: 0.9 });
    assert.equal(pt.move(g, a.id, "battlefield"), g); // no position: nothing to do
    g = pt.sendToBack(g, a.id);
    assert.deepEqual(g.zones.battlefield.map((k) => k.id), [a.id, b.id, c.id]);
    assert.equal(pt.sendToBack(g, a.id), g);
    g = pt.move(g, a.id, "hand");
    assert.deepEqual(g.zones.hand.at(-1), a); // position, tap and counters are gone
  });

  test("free spots: left to right from the top, never on an occupied slot", () => {
    let g = pt.newGame(EDH, rng(1));
    const [a, b, c] = g.zones.hand;
    assert.deepEqual(pt.freeSpot(g, 5, 3), { x: 0, y: 0 });
    g = pt.move(g, a.id, "battlefield", "top", pt.freeSpot(g, 5, 3));
    assert.deepEqual(pt.freeSpot(g, 5, 3), { x: 0.25, y: 0 });
    g = pt.move(g, b.id, "battlefield", "top", { x: 0.27, y: 0.03 }); // dropped by hand near the second slot
    assert.deepEqual(pt.freeSpot(g, 5, 3), { x: 0.5, y: 0 });
    g = pt.move(g, c.id, "battlefield", "top", { x: 0.5, y: 0 });
    assert.deepEqual(pt.freeSpot(g, 3, 2), { x: 1, y: 0 });
    g = pt.move(g, g.zones.hand[0].id, "battlefield", "top", { x: 1, y: 0 });
    assert.deepEqual(pt.freeSpot(g, 3, 2), { x: 0, y: 1 }); // a full first row wraps to the next
    assert.deepEqual(pt.freeSpot(g, 1, 1), { x: 0.08, y: 0.12 }); // full table: fanned out from the corner
    assert.deepEqual(pt.freeSpot(pt.newGame(EDH, rng(1)), 0, 0), { x: 0, y: 0 }); // table not measured yet
  });

  test("transform and face down: only where they make sense, reset when the card leaves", () => {
    let g = pt.newGame(EDH, rng(9));
    const [a, b] = g.zones.hand;
    assert.equal(pt.transform(g, a.id), g); // in hand: nothing to transform
    assert.equal(pt.turnFaceDown(g, a.id), g);
    g = pt.move(g, a.id, "battlefield", "top", { x: 0.5, y: 0.5 });
    g = pt.transform(g, a.id);
    g = pt.turnFaceDown(g, a.id);
    g = pt.toggleTap(g, a.id);
    assert.deepEqual(pick(g.zones.battlefield[0]), { transformed: true, faceDown: true, tapped: true });
    g = pt.turnFaceDown(g, a.id); // face up again, still transformed
    assert.deepEqual(pick(g.zones.battlefield[0]), { transformed: true, faceDown: false, tapped: true });
    g = pt.move(g, a.id, "battlefield", "top", { x: 0.1, y: 0.1 }); // moving around the table keeps its state
    assert.equal(g.zones.battlefield[0].transformed, true);
    g = pt.move(g, a.id, "hand");
    assert.deepEqual(pick(g.zones.hand.at(-1)!), { transformed: undefined, faceDown: undefined, tapped: false });
    // Exile face down (foretell), then turn it up.
    g = pt.turnFaceDown(pt.move(g, b.id, "exile"), b.id);
    assert.equal(g.zones.exile[0].faceDown, true);
    assert.equal(pt.transform(g, b.id), g); // only permanents transform
    g = pt.move(g, b.id, "battlefield", "top", { x: 0, y: 0 }); // cast from exile: face up
    assert.equal(g.zones.battlefield.at(-1)!.faceDown, undefined);
  });

  test("hand order: reorder in hand, drop a card from elsewhere at a position", () => {
    const g = pt.newGame(EDH, rng(3));
    const ids = g.zones.hand.map((c) => c.id);
    const order = (x: pt.Game) => x.zones.hand.map((c) => c.id);
    // The index counts the other cards: first card to slot 2 lands after the next two.
    assert.deepEqual(order(pt.toHand(g, ids[0], 2)), [ids[1], ids[2], ids[0], ...ids.slice(3)]);
    assert.deepEqual(order(pt.toHand(g, ids[6], 0)), [ids[6], ...ids.slice(0, 6)]);
    assert.deepEqual(order(pt.toHand(g, ids[2], 99)), [...ids.filter((i) => i !== ids[2]), ids[2]]);
    assert.equal(pt.toHand(g, ids[3], 3), g); // dropped where it was: nothing changes (no undo step)
    const top = g.zones.library[0].id;
    const drawn = pt.toHand(g, top, 1);
    assert.deepEqual(order(drawn), [ids[0], top, ...ids.slice(1)]);
    assert.equal(drawn.zones.library.length, g.zones.library.length - 1);
    assert.equal(total(drawn), total(g));
    // A permanent returned to hand arrives untapped; a token dragged to the hand is gone.
    const field = pt.toggleTap(pt.move(g, ids[0], "battlefield"), ids[0]);
    const back = pt.toHand(field, ids[0], 0);
    assert.equal(back.zones.hand[0].id, ids[0]);
    assert.equal(back.zones.hand[0].tapped, false);
    const tok = pt.addToken(g, "Goblin");
    const gone = pt.toHand(tok, tok.zones.battlefield[0].id, 0);
    assert.deepEqual(order(gone), ids);
    assert.equal(gone.zones.battlefield.length, 0);
  });

  test("several cards at once: move, tap, into the hand side by side", () => {
    const g = pt.newGame(EDH, rng(4));
    const ids = g.zones.hand.map((c) => c.id);
    const three = ids.slice(0, 3);
    const field = pt.moveAll(g, three, "battlefield", "top", { [ids[0]]: { x: 0.1, y: 0.2 }, [ids[1]]: { x: 0.5, y: 0.6 } });
    assert.deepEqual(field.zones.battlefield.map((c) => [c.id, c.x, c.y]), [[ids[0], 0.1, 0.2], [ids[1], 0.5, 0.6], [ids[2], 0, 0]]);
    assert.equal(field.zones.hand.length, 4);
    const tapped = pt.setTapped(field, [ids[0], ids[2], ids[5]], true); // ids[5] is in hand: left alone
    assert.deepEqual(tapped.zones.battlefield.map((c) => c.tapped), [true, false, true]);
    assert.equal(tapped.zones.hand.every((c) => !c.tapped), true);
    assert.equal(pt.setTapped(tapped, [ids[0], ids[2]], true), tapped);
    assert.deepEqual(pt.setTapped(tapped, three, false).zones.battlefield.map((c) => c.tapped), [false, false, false]);
    // Two permanents and a hand card dropped into the hand at slot 1: side by side, in the order given.
    const hand = pt.toHand(tapped, [ids[2], ids[6], ids[0]], 1);
    assert.deepEqual(hand.zones.hand.map((c) => c.id), [ids[3], ids[2], ids[6], ids[0], ids[4], ids[5]]);
    assert.equal(hand.zones.hand.every((c) => !c.tapped), true);
    assert.equal(pt.toHand(g, [ids[1], ids[2]], 1), g); // a pair dropped where it was
    const gy = pt.moveAll(field, three, "graveyard");
    assert.deepEqual(gy.zones.graveyard.map((c) => c.id), three);
    assert.equal(total(gy), total(g));
  });

  test("power/toughness: set on a permanent, cleared by an empty value or by leaving the table", () => {
    const g0 = pt.newGame(EDH, rng(5));
    const id = g0.zones.hand[0].id;
    assert.equal(pt.setPT(g0, id, "5/5"), g0); // not on the battlefield
    const g = pt.move(g0, id, "battlefield");
    const big = pt.setPT(g, id, " 5 / 5 ");
    assert.equal(big.zones.battlefield[0].pt, "5/5");
    assert.equal(pt.setPT(big, id, "5/5"), big); // no change: no undo step
    assert.equal(pt.move(big, id, "battlefield", "top", { x: 0.5, y: 0.5 }).zones.battlefield[0].pt, "5/5"); // moving it keeps it
    assert.equal("pt" in pt.setPT(big, id, "  ").zones.battlefield[0], false);
    assert.equal("pt" in pt.move(big, id, "hand").zones.hand.at(-1)!, false);
    assert.equal(pt.setPT(g, id, "").zones.battlefield[0], g.zones.battlefield[0]);
    // +1/+1 and -1/-1 start from the printed value; back at the printed value nothing is set.
    const up = pt.bumpPT(g, id, 1, "2/3");
    assert.equal(up.zones.battlefield[0].pt, "3/4");
    assert.equal(pt.bumpPT(up, id, 1, "2/3").zones.battlefield[0].pt, "4/5");
    assert.equal("pt" in pt.bumpPT(up, id, -1, "2/3").zones.battlefield[0], false);
    assert.equal(pt.bumpPT(g, id, -3, "2/3").zones.battlefield[0].pt, "-1/0");
    assert.equal(pt.bumpPT(big, id, 1, "2/3").zones.battlefield[0].pt, "6/6");
    assert.equal(pt.bumpPT(g, id, 1, "*/3"), g); // not a number: left alone
    assert.equal(pt.bumpPT(g, id, 1), g); // no power/toughness at all
    assert.equal(pt.bumpPT(g0, id, 1, "2/3"), g0); // not on the battlefield
  });

  test("tokens carry their art and description; a copy lands beside the original", () => {
    let g = pt.addToken(pt.newGame(EDH, rng(1)), { name: "Goblin", image: "img:goblin", note: "Creature — Goblin · 1/1" }, { x: 0.4, y: 0.4 });
    const t = g.zones.battlefield[0];
    assert.deepEqual({ name: t.name, image: t.image, note: t.note, token: t.token, x: t.x, y: t.y }, { name: "Goblin", image: "img:goblin", note: "Creature — Goblin · 1/1", token: true, x: 0.4, y: 0.4 });
    g = pt.copyPermanent(g, t.id);
    const copy = g.zones.battlefield[1];
    assert.deepEqual([copy.name, copy.image, copy.token], ["Goblin", "img:goblin", true]);
    assert.ok(copy.x > t.x && copy.y > t.y);
  });
});
