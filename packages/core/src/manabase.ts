/**
 * Mana base color analysis: how often can each spell be cast on curve, and how late is it when it can't?
 *
 * Our own Monte Carlo model (no third-party code). Built on the public method popularized by Frank Karsten's
 * "How Many Sources Do You Need to Consistently Cast Your Spells?": shuffle, draw an opening hand with a mulligan
 * rule, play one land a turn, and check each turn whether the mana sources in play can pay a spell's cost.
 *
 *   cast_rate   share of games where the spell is castable on the turn equal to its mana value
 *   avg_delay   average number of turns late (0 when on curve; capped at DELAY_CAP per game)
 *
 * Mana sources: lands (Scryfall produced_mana; fetchlands by the basic types they find), mana rocks and dorks
 * ("{T}: Add ..." permanents, mana from the turn after they're cast), and land-search ramp spells (one extra land
 * the next turn). Modal double-faced cards with a land back count as lands. Every land is treated as entering
 * untapped here; the tapped-land analysis is separate.
 *
 * Not modeled: extra draw/filtering, treasures and rituals, casting several spells in a turn (each spell is judged
 * on its own), colorless-specific {C} and snow {S} costs (treated as generic), Phyrexian mana (paid with life).
 */

import type { CardSummary } from "./scryfall.ts";
import { formatRules } from "./formats.ts";

export const COLORS = ["W", "U", "B", "R", "G"] as const;
export type Color = (typeof COLORS)[number];
const BASIC_TYPES: Record<string, Color> = { plains: "W", island: "U", swamp: "B", mountain: "R", forest: "G" };
export const BASIC_NAMES: Record<Color, string> = { W: "Plains", U: "Island", B: "Swamp", R: "Mountain", G: "Forest" };
const DELAY_CAP = 4;

type CardLike = Pick<CardSummary, "name" | "type_line" | "oracle_text" | "mana_cost" | "cmc" | "produced_mana" | "layout" | "color_identity">;

// ---------------- costs ----------------

/** A cost: generic mana plus colored pips; each pip lists the colors that can pay it (hybrid = several). */
export interface Cost {
  generic: number;
  pips: Color[][];
  /** Mana value used for the "on curve" turn (X counted as Snail/Karsten-style defaults: X=3, XX=2 each, XXX=1 each). */
  value: number;
}

export function parseCost(manaCost: string | null | undefined): Cost {
  const front = (manaCost ?? "").split(" // ")[0];
  let generic = 0;
  let xs = 0;
  const pips: Color[][] = [];
  for (const [, sym] of front.matchAll(/\{([^}]+)\}/g)) {
    const s = sym.toUpperCase();
    if (/^\d+$/.test(s)) generic += Number(s);
    else if (s === "X") xs++;
    else if (s === "C" || s === "S") generic += 1; // colorless-specific and snow: approximated as generic
    else if (s.includes("/P")) continue; // Phyrexian: payable with life
    else if ((COLORS as readonly string[]).includes(s)) pips.push([s as Color]);
    else if (s.includes("/")) {
      const cs = s.split("/").filter((p): p is Color => (COLORS as readonly string[]).includes(p));
      if (cs.length) pips.push(cs); // hybrid ({W/U}) or {2/W} (treated as needing W)
    }
  }
  if (xs) generic += xs * ((({ 1: 3, 2: 2 }) as Record<number, number>)[xs] ?? 1);
  return { generic, pips, value: generic + pips.length };
}

const costKey = (c: Cost) => `${c.generic}|${c.pips.map((p) => p.join("")).sort().join(",")}`;

// ---------------- card classification ----------------

/** One unit of mana a source can make: the colors it may be (empty = colorless only). */
type Unit = Color[];

interface LandSource { kind: "land"; units: Unit[] }
interface RampSource { kind: "ramp"; cost: Cost; units: Unit[]; landSearch: boolean }
type Role = LandSource | RampSource | { kind: "spell" } | { kind: "other_land" };

const isLandFace = (typeLine: string | null | undefined, face: 0 | 1) => (typeLine ?? "").split("//")[face]?.includes("Land") ?? false;

function colorsOf(produced: string[], deckColors: Set<Color>): Color[] {
  if (produced.length >= 5) return [...deckColors]; // "any color" (Command Tower, Arcane Signet): limited to the deck's colors
  return produced.filter((c): c is Color => deckColors.has(c as Color));
}

/** Colors a fetch effect can find: named basic types, or every basic color in the deck for "basic land". */
function fetchColors(text: string, deck: DeckModel): Color[] {
  const m = /search your library for ([^.]*?)card/i.exec(text);
  if (!m) return [];
  const what = m[1].toLowerCase();
  if (/basic land/.test(what) && !Object.keys(BASIC_TYPES).some((t) => what.includes(t))) return [...deck.basicColors];
  const named = Object.entries(BASIC_TYPES).filter(([t]) => what.includes(t)).map(([, c]) => c);
  return named.filter((c) => deck.typeColors.has(c));
}

interface DeckModel {
  colors: Set<Color>;
  /** Colors of basic lands in the deck (what "a basic land card" can find). */
  basicColors: Set<Color>;
  /** Colors available through lands with a basic land type (what "a Forest or Island card" can find). */
  typeColors: Set<Color>;
}

function classify(c: CardLike, deck: DeckModel): Role {
  const text = c.oracle_text ?? "";
  const landFront = isLandFace(c.type_line, 0);
  const landBack = c.layout === "modal_dfc" && isLandFace(c.type_line, 1);
  if (landFront || landBack) {
    const produced = colorsOf(c.produced_mana ?? [], deck.colors);
    if (produced.length) return { kind: "land", units: [produced] };
    if ((c.produced_mana ?? []).includes("C")) return { kind: "land", units: [[]] };
    const fetched = fetchColors(text, deck);
    if (fetched.length) return { kind: "land", units: [fetched] };
    return { kind: "other_land" }; // makes no mana (Maze of Ith) or not modeled
  }
  const cost = parseCost(c.mana_cost);
  const tl = c.type_line ?? "";
  // Mana rocks / dorks: a "{T}: Add ..." ability on a cheap permanent.
  const tap = /\{T\}(?:, [^:]*)?: Add ([^.]*)/.exec(text);
  if (tap && /Artifact|Creature|Enchantment/.test(tl.split("//")[0]) && cost.value <= 4 && !/Sacrifice/i.test(tap[0])) {
    const clause = tap[1];
    const symbols = [...clause.matchAll(/\{([WUBRGC])\}/g)].map((m) => m[1]);
    const produced = colorsOf(c.produced_mana ?? [], deck.colors);
    let units: Unit[];
    if (/any color|any one color|any combination of colors/i.test(clause)) units = [produced.length ? produced : [...deck.colors]];
    else if (symbols.length) units = symbols.map((s) => (s === "C" ? [] : deck.colors.has(s as Color) ? [s as Color] : []));
    else units = [produced];
    if (/\bone mana of\b/i.test(clause) || / or /.test(clause)) units = [Array.from(new Set(units.flat())) as Color[]];
    return { kind: "ramp", cost, units, landSearch: false };
  }
  // Land-search ramp (Rampant Growth, Cultivate): one extra land from next turn.
  if (/search your library for [^.]*land card[^.]*\.[^.]*onto the battlefield|search your library for [^.]*land card[^.]*onto the battlefield/i.test(text) && cost.value <= 4) {
    const colors = fetchColors(text, deck);
    return { kind: "ramp", cost, units: [colors.length ? colors : [...deck.basicColors]], landSearch: true };
  }
  return { kind: "spell" };
}

// ---------------- paying costs ----------------

/** Can these mana units pay the cost? Colored pips are matched to units (bipartite matching), the rest is generic. */
export function canPay(units: Unit[], cost: Cost): boolean {
  if (units.length < cost.value) return false;
  if (!cost.pips.length) return true;
  const owner = new Array<number>(units.length).fill(-1);
  const tryPip = (p: number, seen: boolean[]): boolean => {
    for (let u = 0; u < units.length; u++) {
      if (seen[u] || !cost.pips[p].some((c) => units[u].includes(c))) continue;
      seen[u] = true;
      if (owner[u] === -1 || tryPip(owner[u], seen)) {
        owner[u] = p;
        return true;
      }
    }
    return false;
  };
  for (let p = 0; p < cost.pips.length; p++) if (!tryPip(p, new Array<boolean>(units.length).fill(false))) return false;
  return true;
}

// ---------------- simulation ----------------

/** What a game looks like at the start of a turn's main phase, for judging spells. */
interface Snapshot {
  /** Mana-making lands drawn so far (in hand or played): each is one unit of its colors. */
  lands: Unit[];
  /** Land drops made so far (one per turn while lands were available). */
  drops: number;
  /** Mana from ramp cast on earlier turns. */
  ramp: Unit[];
}

/**
 * Could the player have this spell's mana this turn, choosing their land drops for it? Uses up to `drops` of the
 * lands drawn (any of them could have been the ones played) plus ramp. Each spell is judged on its own.
 */
export function castable(snap: Snapshot, cost: Cost): boolean {
  const landMana = Math.min(snap.drops, snap.lands.length);
  if (landMana + snap.ramp.length < cost.value) return false;
  if (!cost.pips.length) return true;
  // Pips need distinct units: ramp units, or lands (at most landMana of them). Lands grouped by color set.
  const groups = new Map<string, { colors: Unit; left: number }>();
  for (const u of snap.lands) {
    const key = u.join("");
    const g = groups.get(key);
    if (g) g.left++;
    else groups.set(key, { colors: u, left: 1 });
  }
  const gs = [...groups.values()];
  const rampUsed = new Array<boolean>(snap.ramp.length).fill(false);
  const pips = [...cost.pips].sort((a, b) => a.length - b.length);
  const assign = (p: number, landsUsed: number): boolean => {
    if (p === pips.length) return true;
    const pip = pips[p];
    for (let r = 0; r < snap.ramp.length; r++) {
      if (rampUsed[r] || !pip.some((c) => snap.ramp[r].includes(c))) continue;
      rampUsed[r] = true;
      if (assign(p + 1, landsUsed)) return true;
      rampUsed[r] = false;
    }
    if (landsUsed >= landMana) return false;
    for (const g of gs) {
      if (!g.left || !pip.some((c) => g.colors.includes(c))) continue;
      g.left--;
      const ok = assign(p + 1, landsUsed + 1);
      g.left++;
      if (ok) return true;
    }
    return false;
  };
  return assign(0, 0);
}

/** Small seeded PRNG (mulberry32) so results are reproducible. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimCard { role: Role; isLand: boolean }

interface SpellRow { name: string; cost: Cost; qty: number; turn: number; commander: boolean }

export interface SpellResult {
  name: string;
  mana_cost: string;
  qty: number;
  turn: number;
  cast_rate: number;
  avg_delay: number;
  colors: Color[];
  commander?: boolean;
}

export interface ManabaseOptions {
  sims?: number;
  seed?: number;
  /** Also simulate "+1 land" and "+1 basic of each color" variants. */
  variants?: boolean;
}

export interface Variant {
  label: string;
  add: string;
  cast_rate: number;
  avg_delay: number;
  cast_rate_delta: number;
  avg_delay_delta: number;
}

export interface ManabaseResult {
  format: string;
  sims: number;
  deck_size: number;
  lands: number;
  /** Land sources per color (a dual counts for both). */
  sources: Record<string, number>;
  ramp: { name: string; qty: number; kind: "rock_or_dork" | "land_search" }[];
  /** Weighted by copies over every analyzed spell. */
  cast_rate: number;
  avg_delay: number;
  by_color: Record<string, { sources: number; spells: number; cast_rate: number; avg_delay: number }>;
  /** Worst first. */
  spells: SpellResult[];
  variants: Variant[];
  rating: "strong" | "ok" | "needs work";
  notes: string[];
}

function simulate(cards: SimCard[], spells: SpellRow[], opts: { sims: number; seed: number; freeMulligan: boolean }) {
  const rand = rng(opts.seed);
  const maxTurn = Math.min(Math.max(...spells.map((s) => s.turn), 1) + DELAY_CAP, 16);
  const keys = new Map<string, { cost: Cost; turn: number }>();
  for (const s of spells) keys.set(`${costKey(s.cost)}@${s.turn}`, { cost: s.cost, turn: s.turn });
  const onCurve = new Map<string, number>();
  const delay = new Map<string, number>();
  for (const k of keys.keys()) { onCurve.set(k, 0); delay.set(k, 0); }

  const n = cards.length;
  const order = cards.map((_, i) => i);
  const shuffle = () => {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  };

  for (let sim = 0; sim < opts.sims; sim++) {
    // Opening hand: London mulligan with a simple keep rule (2-5 lands); multiplayer formats get one free mulligan.
    let hand: number[] = [];
    let library: number[] = [];
    for (let attempt = 0; ; attempt++) {
      shuffle();
      const seven = order.slice(0, 7);
      const rest = order.slice(7);
      const bottom = Math.max(0, attempt - (opts.freeMulligan ? 1 : 0));
      const kept = [...seven];
      const bottomed: number[] = [];
      // London mulligan: put `bottom` cards back, taking from whichever kind is over-represented
      for (let b = 0; b < bottom; b++) {
        const nl = kept.filter((i) => cards[i].isLand).length;
        const wantLand = nl > kept.length / 2;
        const h = kept.findIndex((i) => cards[i].isLand === wantLand);
        bottomed.push(...kept.splice(h >= 0 ? h : 0, 1));
      }
      const nl = kept.filter((i) => cards[i].isLand).length;
      if ((nl >= 2 && nl <= 5) || attempt >= 2) {
        hand = kept;
        library = [...rest, ...bottomed];
        break;
      }
    }
    const onPlay = sim % 2 === 0;
    let next = 0;
    const inPlay: Unit[] = []; // lands played (greedy) + active ramp: used only to decide which ramp gets cast
    const pending: Unit[] = []; // ramp that starts producing next turn
    const rampActive: Unit[] = [];
    const rampPending: Unit[] = [];
    const colorsInPlay = new Set<Color>();
    // For judging spells: every mana-making land drawn so far, and how many land drops have been possible.
    const landsDrawn: Unit[] = [];
    let landCount = 0;
    let drops = 0;
    const snaps: Snapshot[] = [];
    const draw = (i: number) => {
      const r = cards[i].role;
      if (!cards[i].isLand) return;
      landCount++;
      if (r.kind === "land") landsDrawn.push(...r.units);
    };
    hand.forEach(draw);

    for (let t = 1; t <= maxTurn; t++) {
      if (!(onPlay && t === 1) && next < library.length) { hand.push(library[next]); draw(library[next++]); }
      inPlay.push(...pending.splice(0));
      rampActive.push(...rampPending.splice(0));
      if (landCount > drops) drops++;
      snaps[t] = { lands: [...landsDrawn], drops, ramp: [...rampActive] };
      // land drop: prefer a land that adds a color we don't have yet
      const landIdx = hand.map((i, h) => [i, h] as const).filter(([i]) => cards[i].isLand);
      if (landIdx.length) {
        const score = ([i]: readonly [number, number]) => {
          const r = cards[i].role;
          return r.kind === "land" ? r.units[0].filter((c) => !colorsInPlay.has(c)).length * 10 + r.units[0].length : -1;
        };
        const [best, h] = landIdx.reduce((a, b) => (score(b) > score(a) ? b : a));
        hand.splice(h, 1);
        const r = cards[best].role;
        if (r.kind === "land") for (const u of r.units) { inPlay.push(u); u.forEach((c) => colorsInPlay.add(c)); }
      }
      // cast ramp from hand, cheapest first, within this turn's mana
      let budget = inPlay.length;
      const ramp = hand.filter((i) => cards[i].role.kind === "ramp").sort((a, b) => (cards[a].role as RampSource).cost.value - (cards[b].role as RampSource).cost.value);
      for (const i of ramp) {
        const r = cards[i].role as RampSource;
        if (r.cost.value > budget || !canPay(inPlay, r.cost)) continue;
        budget -= r.cost.value;
        hand.splice(hand.indexOf(i), 1);
        for (const u of r.units) { pending.push(u); rampPending.push(u); u.forEach((c) => colorsInPlay.add(c)); }
      }
    }

    for (const [k, { cost, turn }] of keys) {
      let d = DELAY_CAP;
      for (let t = turn; t <= Math.min(turn + DELAY_CAP - 1, maxTurn); t++) {
        if (castable(snaps[t], cost)) { d = t - turn; break; }
      }
      if (d === 0) onCurve.set(k, onCurve.get(k)! + 1);
      delay.set(k, delay.get(k)! + d);
    }
  }
  return (s: SpellRow) => {
    const k = `${costKey(s.cost)}@${s.turn}`;
    return { cast_rate: onCurve.get(k)! / opts.sims, avg_delay: delay.get(k)! / opts.sims };
  };
}

const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;

/**
 * Analyze a deck's colored mana. `cards` maps every name in commanders + mainboard to its Scryfall summary;
 * names without data are skipped (reported in notes).
 */
export function analyzeManabase(
  deck: { format?: string; commanders: string[]; boards: { mainboard: Record<string, number> } },
  cards: Record<string, CardLike | undefined>,
  opts: ManabaseOptions = {},
): ManabaseResult {
  const sims = Math.max(200, Math.min(opts.sims ?? 4000, 50000));
  const seed = opts.seed ?? 1;
  const rules = formatRules(deck.format);
  const notes: string[] = [];

  // Deck colors: the commanders' identity in commander formats, else every color in the spells' costs.
  const colors = new Set<Color>();
  const missing: string[] = [];
  const main = Object.entries(deck.boards.mainboard);
  if (rules.commander && deck.commanders.length) for (const c of deck.commanders) for (const x of cards[c]?.color_identity ?? []) colors.add(x as Color);
  else for (const [n] of [...main, ...deck.commanders.map((c) => [c, 1] as const)]) for (const p of parseCost(cards[n]?.mana_cost).pips) p.forEach((c) => colors.add(c));
  const basicColors = new Set<Color>();
  const typeColors = new Set<Color>();
  for (const [n] of main) {
    const c = cards[n];
    if (!c || !isLandFace(c.type_line, 0)) continue;
    const tl = (c.type_line ?? "").toLowerCase();
    for (const [t, col] of Object.entries(BASIC_TYPES)) {
      if (!tl.includes(t)) continue;
      typeColors.add(col);
      if (tl.includes("basic")) basicColors.add(col);
    }
  }
  const model: DeckModel = { colors, basicColors, typeColors };

  // Build the library and the spells to judge.
  const library: SimCard[] = [];
  const spellRows: SpellRow[] = [];
  const ramp: ManabaseResult["ramp"] = [];
  const sources: Record<string, number> = Object.fromEntries([...colors].map((c) => [c, 0]));
  let lands = 0;
  for (const [name, qty] of main) {
    const c = cards[name];
    if (!c) { missing.push(name); continue; }
    const role = classify(c, model);
    const isLand = role.kind === "land" || role.kind === "other_land";
    for (let i = 0; i < qty; i++) library.push({ role, isLand });
    if (isLand) {
      lands += qty;
      if (role.kind === "land") for (const col of new Set(role.units.flat())) sources[col] = (sources[col] ?? 0) + qty;
      continue;
    }
    if (role.kind === "ramp") ramp.push({ name, qty, kind: role.landSearch ? "land_search" : "rock_or_dork" });
    const cost = parseCost(c.mana_cost);
    spellRows.push({ name, cost, qty, turn: Math.max(1, cost.value), commander: false });
  }
  for (const name of deck.commanders) {
    const c = cards[name];
    if (!c) { missing.push(name); continue; }
    const cost = parseCost(c.mana_cost);
    spellRows.push({ name, cost, qty: 1, turn: Math.max(1, cost.value), commander: true });
  }
  if (missing.length) notes.push(`No card data for: ${missing.join(", ")}`);

  const empty: ManabaseResult = {
    format: rules.id, sims, deck_size: library.length, lands, sources, ramp, cast_rate: 0, avg_delay: 0, by_color: {}, spells: [], variants: [], rating: "needs work", notes,
  };
  if (!library.length || !spellRows.length) {
    notes.push("Nothing to analyze: the deck needs lands and spells.");
    return empty;
  }

  const freeMulligan = rules.commander;
  const run = (lib: SimCard[]) => {
    const res = simulate(lib, spellRows, { sims, seed, freeMulligan });
    const rows = spellRows.map((s) => ({ s, ...res(s) }));
    const total = rows.reduce((a, r) => a + r.s.qty, 0);
    const cast = rows.reduce((a, r) => a + r.cast_rate * r.s.qty, 0) / total;
    const del = rows.reduce((a, r) => a + r.avg_delay * r.s.qty, 0) / total;
    return { rows, cast, del };
  };
  const base = run(library);

  const spells: SpellResult[] = base.rows
    .map(({ s, cast_rate, avg_delay }) => ({
      name: s.name,
      mana_cost: cards[s.name]?.mana_cost ?? "",
      qty: s.qty,
      turn: s.turn,
      cast_rate: round(cast_rate),
      avg_delay: round(avg_delay, 2),
      colors: [...new Set(s.cost.pips.flat())],
      ...(s.commander ? { commander: true } : {}),
    }))
    .sort((a, b) => a.cast_rate - b.cast_rate || b.avg_delay - a.avg_delay || a.name.localeCompare(b.name));

  const byColor: ManabaseResult["by_color"] = {};
  for (const col of COLORS) {
    if (!colors.has(col)) continue;
    const rows = base.rows.filter((r) => r.s.cost.pips.some((p) => p.includes(col)));
    const q = rows.reduce((a, r) => a + r.s.qty, 0);
    byColor[col] = {
      sources: sources[col] ?? 0,
      spells: q,
      cast_rate: q ? round(rows.reduce((a, r) => a + r.cast_rate * r.s.qty, 0) / q) : 1,
      avg_delay: q ? round(rows.reduce((a, r) => a + r.avg_delay * r.s.qty, 0) / q, 2) : 0,
    };
  }

  const variants: Variant[] = [];
  if (opts.variants ?? true) {
    const tries: { label: string; add: string; card: SimCard }[] = [
      { label: "+1 land (colorless)", add: "Wastes", card: { role: { kind: "land", units: [[]] }, isLand: true } },
      ...[...colors].map((col) => ({ label: `+1 ${BASIC_NAMES[col]}`, add: BASIC_NAMES[col], card: { role: { kind: "land", units: [[col]] } as Role, isLand: true } })),
    ];
    for (const v of tries) {
      const r = run([...library, v.card]);
      variants.push({
        label: v.label, add: v.add, cast_rate: round(r.cast), avg_delay: round(r.del, 2),
        cast_rate_delta: round(r.cast - base.cast), avg_delay_delta: round(r.del - base.del, 2),
      });
    }
    variants.sort((a, b) => b.cast_rate_delta - a.cast_rate_delta);
  }

  const lfc = library.filter((c) => c.role.kind === "other_land").length;
  if (lfc) notes.push(`${lfc} land(s) make no colored mana in this model (utility lands, or fetches with no matching targets).`);
  notes.push("Lands are treated as entering untapped; tapped-land impact is a separate analysis.");
  notes.push("Each spell is judged alone (no casting several spells in a turn); draw, treasures and rituals aren't counted.");

  const rating = base.cast >= 0.9 || base.del <= 0.3 ? "strong" : base.cast >= 0.8 || base.del <= 0.6 ? "ok" : "needs work";
  return {
    format: rules.id, sims, deck_size: library.length, lands, sources, ramp, cast_rate: round(base.cast), avg_delay: round(base.del, 2),
    by_color: byColor, spells, variants, rating, notes,
  };
}
