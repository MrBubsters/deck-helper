/**
 * Solo playtest ("goldfish") game state: pure functions over an immutable Game, so the UI is a thin view and the rules
 * are testable. No rules enforcement: like a paper deck on a table, the player moves cards where they want.
 *
 * Zones are ordered lists; the library's index 0 is the top card. Commanders start in the command zone. Tokens exist
 * only on the battlefield and vanish when they leave it.
 *
 * The battlefield is a free-form table: each permanent has a position (x, y from 0 to 1 across the space a card can
 * travel, so layouts survive a resize) and the list order is the stacking order (last = on top). Cards may overlap,
 * which is how attachments work: put the Aura on or under its creature.
 */

export const ZONES = ["library", "hand", "battlefield", "graveyard", "exile", "command"] as const;
export type Zone = (typeof ZONES)[number];
export const ZONE_LABEL: Record<Zone, string> = { library: "Library", hand: "Hand", battlefield: "Battlefield", graveyard: "Graveyard", exile: "Exile", command: "Command zone" };

export interface PCard {
  /** Unique per physical card in this game. */
  id: number;
  name: string;
  tapped: boolean;
  /** Generic counters (+1/+1, loyalty, charge, ...): the player knows which. */
  counters: number;
  token?: boolean;
  commander?: boolean;
  /** Position on the battlefield (0..1); kept at 0 elsewhere. */
  x: number;
  y: number;
  /** Tokens: card image, and what it is (type line and power/toughness) for when there's no image. */
  image?: string;
  note?: string;
  /** A double-faced card showing its back face (battlefield only). */
  transformed?: boolean;
  /** Face down: morph, manifest, disguise on the battlefield; foretell and the like in exile. */
  faceDown?: boolean;
  /** Power/toughness as the player set it ("5/5"), shown instead of the printed one (battlefield only). */
  pt?: string;
}

export interface Pos { x: number; y: number }
/** What a token is: a name, plus art and a description when it comes from the deck's token list. */
export interface TokenSpec { name: string; image?: string | null; note?: string | null }
const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

export interface Game {
  zones: Record<Zone, PCard[]>;
  turn: number;
  life: number;
  /** Mulligans taken this game. */
  mulligans: number;
  /** Cards still to put on the bottom after a mulligan (London mulligan). */
  toBottom: number;
  /** Times a commander was cast from the command zone (tax = 2 per cast). */
  commanderCasts: number;
  /** Next card id. */
  nextId: number;
}

export interface PlaytestDeck {
  commanders: string[];
  mainboard: Record<string, number>;
  /** Commander formats: 40 life, commanders in the command zone, first mulligan free. */
  commander: boolean;
}

export type Rng = () => number;

/** Fisher-Yates; returns a new array. */
export function shuffled<T>(list: readonly T[], rng: Rng = Math.random): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const HAND_SIZE = 7;
const emptyZones = (): Record<Zone, PCard[]> => ({ library: [], hand: [], battlefield: [], graveyard: [], exile: [], command: [] });

/** Shuffle up and draw seven. */
export function newGame(deck: PlaytestDeck, rng: Rng = Math.random): Game {
  let id = 1;
  const card = (name: string, extra: Partial<PCard> = {}): PCard => ({ id: id++, name, tapped: false, counters: 0, x: 0, y: 0, ...extra });
  const zones = emptyZones();
  const library: PCard[] = [];
  for (const [name, qty] of Object.entries(deck.mainboard)) for (let i = 0; i < qty; i++) library.push(card(name));
  // Commander formats keep commanders in the command zone; elsewhere they're just part of the library.
  for (const name of deck.commanders) (deck.commander ? zones.command : library).push(card(name, deck.commander ? { commander: true } : {}));
  const lib = shuffled(library, rng);
  zones.hand = lib.slice(0, HAND_SIZE);
  zones.library = lib.slice(HAND_SIZE);
  return { zones, turn: 1, life: deck.commander ? 40 : 20, mulligans: 0, toBottom: 0, commanderCasts: 0, nextId: id };
}

const find = (g: Game, id: number): { zone: Zone; index: number; card: PCard } | null => {
  for (const zone of ZONES) {
    const index = g.zones[zone].findIndex((c) => c.id === id);
    if (index >= 0) return { zone, index, card: g.zones[zone][index] };
  }
  return null;
};
export const zoneOf = (g: Game, id: number): Zone | null => find(g, id)?.zone ?? null;

/** Draw up to n cards (stops at an empty library). */
export function draw(g: Game, n = 1): Game {
  const k = Math.min(n, g.zones.library.length);
  if (k <= 0) return g;
  return { ...g, zones: { ...g.zones, hand: [...g.zones.hand, ...g.zones.library.slice(0, k)], library: g.zones.library.slice(k) } };
}

/**
 * London mulligan: shuffle the hand into the library, draw seven, then owe one card on the bottom per mulligan
 * (`toBottom`; the player picks them with `move(..., "library", "bottom")`). `free` skips the first one (Commander).
 */
export function mulligan(g: Game, opts: { free?: boolean } = {}, rng: Rng = Math.random): Game {
  const lib = shuffled([...g.zones.library, ...g.zones.hand], rng);
  const mulligans = g.mulligans + 1;
  const owed = Math.max(0, Math.min(HAND_SIZE, mulligans - (opts.free ? 1 : 0)));
  return { ...g, zones: { ...g.zones, hand: lib.slice(0, HAND_SIZE), library: lib.slice(HAND_SIZE) }, mulligans, toBottom: owed };
}

/**
 * Move a card to a zone. `where`: "top"/"bottom" matter for the library (default top); other zones append.
 * `pos`: where it lands on the battlefield; moving a permanent that is already there repositions it. Either way it
 * comes to the front. Leaving the battlefield untaps and clears counters; tokens that leave it are gone. A commander
 * cast from the command zone to the battlefield counts toward commander tax. Putting a card from hand on the bottom
 * of the library pays off a mulligan.
 */
export function move(g: Game, id: number, to: Zone, where: "top" | "bottom" = "top", pos?: Pos): Game {
  const at = find(g, id);
  if (!at) return g;
  if (at.zone === to && to !== "library" && !(to === "battlefield" && pos)) return g;
  const zones = { ...g.zones, [at.zone]: g.zones[at.zone].filter((c) => c.id !== id) };
  let { toBottom, commanderCasts } = g;
  const leavingField = at.zone === "battlefield" && to !== "battlefield";
  if (!(at.card.token && leavingField)) {
    // A card changing zones arrives front face up (move it around the battlefield and it keeps its state).
    const { transformed: _t, faceDown: _f, pt: _p, ...fresh } = at.card;
    const card: PCard = to === "battlefield"
      ? { ...(at.zone === "battlefield" ? at.card : fresh), x: clamp01(pos?.x ?? at.card.x), y: clamp01(pos?.y ?? at.card.y) }
      : { ...fresh, tapped: false, counters: 0, x: 0, y: 0 };
    zones[to] = to === "library" && where === "top" ? [card, ...zones[to]] : [...zones[to], card];
  }
  if (at.zone === "hand" && to === "library" && where === "bottom" && toBottom > 0) toBottom--;
  if (at.zone === "command" && to === "battlefield" && at.card.commander) commanderCasts++;
  return { ...g, zones, toBottom, commanderCasts };
}

/**
 * Put cards into the hand at a position: `index` counts the hand's other cards from the left (0 = leftmost, past the
 * end = rightmost). Reorders cards already in hand; cards from other zones move there first (see `move`). Several
 * cards land side by side, in the order given.
 */
export function toHand(g: Game, ids: number | readonly number[], index: number): Game {
  const list = typeof ids === "number" ? [ids] : ids;
  const moved = list.reduce((x, id) => move(x, id, "hand"), g);
  const group = list.map((id) => moved.zones.hand.find((c) => c.id === id)).filter((c): c is PCard => !!c);
  if (!group.length) return moved; // tokens that left the battlefield are gone
  const rest = moved.zones.hand.filter((c) => !list.includes(c.id));
  const i = Math.max(0, Math.min(rest.length, Math.floor(index)));
  const hand = [...rest.slice(0, i), ...group, ...rest.slice(i)];
  if (hand.length === g.zones.hand.length && hand.every((c, n) => c === g.zones.hand[n])) return g; // dropped where it was
  return { ...moved, zones: { ...moved.zones, hand } };
}

/** Move several cards at once (see `move`), in the order given. `pos`: where each lands on the battlefield, by id. */
export function moveAll(g: Game, ids: readonly number[], to: Zone, where: "top" | "bottom" = "top", pos?: Record<number, Pos>): Game {
  return ids.reduce((x, id) => move(x, id, to, where, pos?.[id]), g);
}

/** Tap or untap several permanents (cards elsewhere are left alone). */
export function setTapped(g: Game, ids: readonly number[], tapped: boolean): Game {
  if (!g.zones.battlefield.some((c) => ids.includes(c.id) && c.tapped !== tapped)) return g;
  return { ...g, zones: { ...g.zones, battlefield: g.zones.battlefield.map((c) => (ids.includes(c.id) && c.tapped !== tapped ? { ...c, tapped } : c)) } };
}

const mapCard = (g: Game, id: number, f: (c: PCard) => PCard): Game => {
  const at = find(g, id);
  if (!at) return g;
  return { ...g, zones: { ...g.zones, [at.zone]: g.zones[at.zone].map((c) => (c.id === id ? f(c) : c)) } };
};

/** Turn a double-faced permanent to its other face (battlefield only). */
export function transform(g: Game, id: number): Game {
  return zoneOf(g, id) === "battlefield" ? mapCard(g, id, (c) => ({ ...c, transformed: !c.transformed })) : g;
}

/** Turn a card face down or face up: on the battlefield (morph, manifest) or in exile (foretell). */
export function turnFaceDown(g: Game, id: number): Game {
  const zone = zoneOf(g, id);
  return zone === "battlefield" || zone === "exile" ? mapCard(g, id, (c) => ({ ...c, faceDown: !c.faceDown })) : g;
}

/** Tap or untap a permanent (battlefield only). */
export function toggleTap(g: Game, id: number): Game {
  return zoneOf(g, id) === "battlefield" ? mapCard(g, id, (c) => ({ ...c, tapped: !c.tapped })) : g;
}

export function untapAll(g: Game): Game {
  return { ...g, zones: { ...g.zones, battlefield: g.zones.battlefield.map((c) => (c.tapped ? { ...c, tapped: false } : c)) } };
}

/** Add (or remove, with a negative delta) counters on a permanent; never below zero. */
export function addCounters(g: Game, id: number, delta: number): Game {
  return zoneOf(g, id) === "battlefield" ? mapCard(g, id, (c) => ({ ...c, counters: Math.max(0, c.counters + delta) })) : g;
}

/** Set a permanent's power/toughness ("5/5", or any short text); empty goes back to what's printed on it. */
export function setPT(g: Game, id: number, text: string): Game {
  const at = find(g, id);
  const value = text.trim().replace(/\s*\/\s*/, "/").slice(0, 9);
  if (!at || at.zone !== "battlefield" || (at.card.pt ?? "") === value) return g;
  return mapCard(g, id, ({ pt: _p, ...c }) => (value ? { ...c, pt: value } : c));
}

/**
 * Add `delta` to both power and toughness (+1/+1, -1/-1). `printed`: the permanent's own power/toughness, the starting
 * point until the player has set one. Nothing happens unless both are plain numbers ("*" can't be added to).
 */
export function bumpPT(g: Game, id: number, delta: number, printed = ""): Game {
  const at = find(g, id);
  const m = /^(-?\d+)\/(-?\d+)$/.exec(at?.card.pt ?? printed);
  if (!at || !m) return g;
  const value = `${Number(m[1]) + delta}/${Number(m[2]) + delta}`;
  return setPT(g, id, value === printed ? "" : value); // back at the printed value: nothing is set any more
}

/** Untap, advance the turn and draw. */
export function nextTurn(g: Game): Game {
  return draw({ ...untapAll(g), turn: g.turn + 1 });
}

export function shuffleLibrary(g: Game, rng: Rng = Math.random): Game {
  return { ...g, zones: { ...g.zones, library: shuffled(g.zones.library, rng) } };
}

/** Put a token onto the battlefield at `pos`. */
export function addToken(g: Game, token: TokenSpec | string, pos: Pos = { x: 0, y: 0 }): Game {
  const spec = typeof token === "string" ? { name: token } : token;
  const name = spec.name.trim();
  if (!name) return g;
  const card: PCard = {
    id: g.nextId, name, tapped: false, counters: 0, token: true, x: clamp01(pos.x), y: clamp01(pos.y),
    ...(spec.image ? { image: spec.image } : {}), ...(spec.note ? { note: spec.note } : {}),
  };
  return { ...g, nextId: g.nextId + 1, zones: { ...g.zones, battlefield: [...g.zones.battlefield, card] } };
}

/** Another token like this permanent (a copy of a token, or a token copy of a card), set down just beside it. */
export function copyPermanent(g: Game, id: number, offset = 0.03): Game {
  const at = find(g, id);
  if (!at || at.zone !== "battlefield") return g;
  const c = at.card;
  return addToken(g, { name: c.name, image: c.image, note: c.note }, { x: c.x + offset, y: c.y + offset });
}

/** Slide a permanent under everything else (e.g. an Aura under the creature it enchants). */
export function sendToBack(g: Game, id: number): Game {
  const at = find(g, id);
  if (!at || at.zone !== "battlefield" || at.index === 0) return g;
  return { ...g, zones: { ...g.zones, battlefield: [at.card, ...g.zones.battlefield.filter((c) => c.id !== id)] } };
}

/**
 * A free spot for a card arriving without a drop point (played by click, a new token). The table is a grid of
 * `cols` x `rows` card-sized slots, filled left to right from the top. Returns the first slot no permanent is
 * sitting in, or a slightly offset spot on the first slot when all are taken.
 */
export function freeSpot(g: Game, cols: number, rows: number): Pos {
  cols = Math.max(1, Math.floor(cols));
  rows = Math.max(1, Math.floor(rows));
  const fx = (c: number) => (cols === 1 ? 0 : c / (cols - 1));
  const fy = (r: number) => (rows === 1 ? 0 : r / (rows - 1));
  const taken = (x: number, y: number) => g.zones.battlefield.some((c) => Math.abs(c.x - x) < 0.5 / cols && Math.abs(c.y - y) < 0.5 / rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (!taken(fx(c), fy(r))) return { x: fx(c), y: fy(r) };
  const n = g.zones.battlefield.length % 8;
  return { x: 0.02 * n, y: 0.03 * n };
}

export function changeLife(g: Game, delta: number): Game {
  return { ...g, life: g.life + delta };
}

/** Put the top n cards of the library into the graveyard. */
export function mill(g: Game, n = 1): Game {
  const k = Math.min(n, g.zones.library.length);
  if (k <= 0) return g;
  return { ...g, zones: { ...g.zones, graveyard: [...g.zones.graveyard, ...g.zones.library.slice(0, k)], library: g.zones.library.slice(k) } };
}
