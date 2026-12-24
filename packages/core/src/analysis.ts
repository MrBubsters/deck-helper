/**
 * Heuristic role tagging and deck health checks.
 *
 * Role tags are regex heuristics on oracle text: good enough to count "how much ramp do I have",
 * not a replacement for reading the card.
 */

import type { Deck } from "./deck.ts";
import type { CardSummary } from "./scryfall.ts";
import { collection } from "./scryfall.ts";
import { copyLimit, formatRules } from "./formats.ts";
import { countLandSources } from "./manabase.ts";

export const ROLE_PATTERNS: Record<string, string[]> = {
  ramp: [
    String.raw`add \{`, "add (one|two|three) mana", String.raw`search your library for (a|up to \w+) .*land.* onto the battlefield`,
    String.raw`put (a|up to \w+) .*land cards? .*onto the battlefield`, String.raw`create (a|\w+) treasure`,
    "you may play an additional land",
  ],
  draw: [String.raw`draw (a|two|three|four|x|that many) cards?`, "draws? cards? equal", "investigate", "exile the top .* you may play", "connive"],
  removal: [
    "destroy target", "exile target (?!.*from (a|your) graveyard)", String.raw`deals? .* damage to (any target|target creature|target planeswalker)`,
    String.raw`target (creature|permanent) gets -\d+/-\d+`, "return target (nonland )?(creature|permanent).* to its owner's hand",
    "fights? target", "target player sacrifices", "each opponent sacrifices",
  ],
  counterspell: ["counter target"],
  wipe: ["destroy all", "exile all", "all creatures get -", "each creature deals? .*damage to itself",
    String.raw`deals? \d+ damage to each creature`, "return all (nonland )?(creatures|permanents)"],
  tutor: [String.raw`search your library for (a|an|up to \w+) (?!basic)(?!.*\bland\b)`],
  protection: ["(gains?|have|has) (hexproof|indestructible|shroud|protection)", "phases? out"],
  recursion: ["return .* from your graveyard to (your hand|the battlefield)", "from your graveyard onto the battlefield"],
  tokens: ["create .* tokens?"],
  sac_outlet: [String.raw`sacrifice (a|another) (creature|permanent|artifact)\s*:`],
};
export const ROLES = Object.keys(ROLE_PATTERNS);
const COMPILED: Array<[string, RegExp[]]> = Object.entries(ROLE_PATTERNS).map(([r, ps]) => [r, ps.map((p) => new RegExp(p, "i"))]);

/** Rough Commander targets for a typical 99 (other formats: formats.ts). Agents should adjust to the deck's plan. */
export const TARGETS: Record<string, [number, number]> = { land: [35, 38], ramp: [10, 12], draw: [10, 12], removal: [8, 12], wipe: [2, 4] };

type CardLike = Pick<CardSummary, "type_line" | "oracle_text">;

export function roles(card: CardLike): string[] {
  const typeLine = card.type_line ?? "";
  let text = card.oracle_text ?? "";
  const out: string[] = [];
  if (typeLine.split("//")[0].includes("Land")) {
    out.push("land");
    text = ""; // lands that make mana are not "ramp" in the usual sense
  }
  for (const [role, pats] of COMPILED) if (pats.some((p) => p.test(text))) out.push(role);
  return out;
}

const TYPE_ORDER = ["Land", "Creature", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment"];
export function primaryType(card: Pick<CardSummary, "type_line">): string {
  const tl = (card.type_line ?? "").split("//")[0];
  return TYPE_ORDER.find((t) => tl.includes(t)) ?? "Other";
}

export interface Analysis {
  name: string;
  commanders: string[];
  format: string;
  format_label: string;
  /** Main deck size the format wants (commanders included) and whether it is exact. */
  deck_size: { min: number; exact?: boolean };
  /** Role targets used for role_gaps. */
  targets: Record<string, [number, number]>;
  color_identity: string;
  card_count: number;
  avg_cmc_nonland: number;
  curve: Record<string, number>;
  /**
   * The curve split by card color: mana value -> color -> nonland cards. Colors are W, U, B, R, G and C (colorless).
   * A multicolor card counts under each of its colors, so the colors of a mana value can add up to more than `curve`.
   */
  curve_colors: Record<string, Record<string, number>>;
  /** Color demand against color supply, keyed W, U, B, R, G and C (colorless), in that order; a color with nothing is left out. */
  mana: {
    /** Colored symbols in the mana costs of the main deck and the commanders (a hybrid symbol counts for each of its colors; C is {C}). */
    symbols: Record<string, number>;
    /** Main-deck lands that can make each color (a dual counts for both; C is lands that make only colorless). */
    sources: Record<string, number>;
  };
  types: Record<string, number>;
  roles: Record<string, number>;
  role_gaps: Record<string, string>;
  game_changers: string[];
  est_price_usd: number;
  issues: string[];
  role_cards?: Record<string, string[]>;
}

/** A card's legality in a format; falls back to commander_legal for summaries cached before legalities existed. */
function legalityOf(c: CardSummary, format: string): string | null {
  if (c.legalities && Object.keys(c.legalities).length) return c.legalities[format] ?? null;
  return format === "commander" ? (c.commander_legal ? "legal" : "not_legal") : null;
}

/**
 * A deck's colors in WUBRG order. Commander formats use the commanders' color identity; other formats use the
 * union of the main deck's color identities (colorless only when nothing has a color, i.e. "").
 */
export function deckColors(
  deck: { format?: string; commanders: string[]; boards: { mainboard: Record<string, number> } },
  cards: Record<string, Pick<CardSummary, "color_identity"> | undefined>,
): string {
  const src = formatRules(deck.format).commander ? deck.commanders : [...deck.commanders, ...Object.keys(deck.boards.mainboard)];
  const ci = new Set(src.flatMap((n) => cards[n]?.color_identity ?? []));
  return [..."WUBRG"].filter((x) => ci.has(x)).join("");
}

const countDesc = (m: Map<string, number>) => Object.fromEntries([...m.entries()].sort((a, b) => b[1] - a[1]));
const inc = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const round2 = (n: number) => Math.round(n * 100) / 100;

const MANA_KEYS = ["W", "U", "B", "R", "G", "C"];
/** A record's entries in the given key order, without the keys it does not have. */
const inOrder = (record: Record<string, number>, keys: string[]) => Object.fromEntries(keys.filter((k) => k in record).map((k) => [k, record[k]]));

/** The colors a card counts under on the curve: each of its colors, or C for none. */
function curveColorsOf(card: Pick<CardSummary, "colors">): string[] {
  const colors = [...new Set(card.colors ?? [])].filter((c) => MANA_KEYS.includes(c));
  return colors.length ? colors : ["C"];
}

/** Add a mana cost's colored symbols to `counts`: {W/U} counts for W and U, {2/W} and {W/P} for W, {C} for C. */
function countSymbols(counts: Map<string, number>, manaCost: string | null | undefined, qty: number): void {
  for (const [, symbol] of (manaCost ?? "").matchAll(/\{([^}]+)\}/g))
    for (const part of new Set(symbol.toUpperCase().split("/"))) if (MANA_KEYS.includes(part)) inc(counts, part, qty);
}

export async function analyze(deck: Deck): Promise<Analysis> {
  const fmt = formatRules(deck.format);
  const names = [...deck.commanders, ...Object.keys(deck.boards.mainboard), ...Object.keys(deck.boards.sideboard)];
  const { found: cards, missing } = await collection(names);
  const ci = new Set<string>(deckColors(deck, cards));

  const curve = new Map<string, number>(), types = new Map<string, number>(), roleCounts = new Map<string, number>();
  const roleCards: Record<string, string[]> = {};
  const curveColors: Record<string, Record<string, number>> = {};
  const symbols = new Map<string, number>();
  for (const name of deck.commanders) countSymbols(symbols, cards[name]?.mana_cost, 1);
  const issues: string[] = [];
  const gameChangers: string[] = [];
  let usd = 0;

  for (const [name, qty] of Object.entries(deck.boards.mainboard)) {
    const c = cards[name];
    if (!c) continue;
    const pt = primaryType(c);
    inc(types, pt, qty);
    if (pt !== "Land") {
      const manaValue = String(Math.min(Math.trunc(c.cmc ?? 0), 7));
      inc(curve, manaValue, qty);
      const byColor = (curveColors[manaValue] ??= {});
      for (const color of curveColorsOf(c)) byColor[color] = (byColor[color] ?? 0) + qty;
      countSymbols(symbols, c.mana_cost, qty);
    }
    for (const r of roles(c)) {
      inc(roleCounts, r, qty);
      (roleCards[r] ??= []).push(name);
    }
    usd += (c.usd ?? 0) * qty;
    if (c.game_changer) gameChangers.push(name);
    if (fmt.commander && deck.commanders.length && !c.color_identity.every((x) => ci.has(x)))
      issues.push(`Outside color identity ${[...ci].sort().join("")}: ${name} (${c.color_identity.join("")})`);
  }

  // Legality and copy limits over everything that is played: commanders, main deck and sideboard.
  const played = new Map<string, number>();
  for (const c of deck.commanders) inc(played, c);
  for (const b of ["mainboard", "sideboard"] as const) for (const [n, q] of Object.entries(deck.boards[b])) inc(played, n, q);
  for (const [name, qty] of played) {
    const c = cards[name];
    if (!c) continue;
    const legality = legalityOf(c, fmt.id);
    if (fmt.known && legality && legality !== "legal" && legality !== "restricted") issues.push(`Not ${fmt.label}-legal: ${name} (${legality.replace("_", " ")})`);
    const limit = copyLimit(c, fmt, legality ?? undefined);
    if (qty > limit) issues.push(limit === 1 ? (legality === "restricted" ? `Restricted (max 1): ${qty}x ${name}` : `Singleton violation: ${qty}x ${name}`) : `Too many copies (max ${limit}): ${qty}x ${name}`);
  }

  const total = deck.count("mainboard");
  if (fmt.size.exact && total !== fmt.size.min) issues.push(`Deck has ${total} cards${deck.commanders.length ? " including commanders" : ""} (needs ${fmt.size.min})`);
  else if (!fmt.size.exact && total < fmt.size.min) issues.push(`Deck has ${total} cards (needs at least ${fmt.size.min})`);
  const side = deck.count("sideboard");
  if (fmt.sideboard != null && side > fmt.sideboard) issues.push(`Sideboard has ${side} cards (max ${fmt.sideboard})`);
  if (missing.length) issues.push(`Unrecognized card names: ${missing.join(", ")}`);

  const nonland = Object.keys(deck.boards.mainboard).map((n) => cards[n]).filter((c): c is CardSummary => !!c && primaryType(c) !== "Land");
  const avg = nonland.length ? round2(nonland.reduce((s, c) => s + (c.cmc ?? 0), 0) / nonland.length) : 0;

  const gaps: Record<string, string> = {};
  for (const [role, [lo, hi]] of Object.entries(fmt.targets)) {
    const have = role === "land" ? (types.get("Land") ?? 0) : (roleCounts.get(role) ?? 0);
    if (have < lo) gaps[role] = `${have} (want ${lo}-${hi})`;
    else if (have > hi + 3) gaps[role] = `${have} (high; typical ${lo}-${hi})`;
  }

  return {
    name: deck.name,
    commanders: deck.commanders,
    format: fmt.id,
    format_label: fmt.label,
    deck_size: fmt.size,
    targets: fmt.targets,
    color_identity: [..."WUBRG"].filter((c) => ci.has(c)).join(""),
    card_count: total,
    avg_cmc_nonland: avg,
    curve: Object.fromEntries([...curve.entries()].sort(([a], [b]) => Number(a) - Number(b))),
    curve_colors: Object.fromEntries(Object.keys(curveColors).sort((a, b) => Number(a) - Number(b)).map((k) => [k, inOrder(curveColors[k], MANA_KEYS)])),
    mana: { symbols: inOrder(Object.fromEntries(symbols), MANA_KEYS), sources: inOrder(countLandSources(deck, cards), MANA_KEYS) },
    types: countDesc(types),
    roles: countDesc(roleCounts),
    role_gaps: gaps,
    game_changers: gameChangers,
    est_price_usd: round2(usd),
    issues,
    role_cards: roleCards,
  };
}
