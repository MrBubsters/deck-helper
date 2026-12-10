/**
 * Candidate generation + scoring.
 *
 * Pool sources (all optional, merged):
 *   EDHREC commander page            ("commander")
 *   EDHREC commander+theme pages     ("commander:<theme>")
 *   EDHREC theme pages in the colors ("theme:<theme>")   -- for commander-less exploration
 *   Scryfall searches                ("scryfall:<query>")
 *
 * Every candidate is enriched with Scryfall data, filtered for legality and color identity, and scored.
 * The score is deliberately simple and explained in `why` so an agent (or person) can overrule it:
 *   score = synergy + 0.6*inclusion + 0.15 per theme page + ~0.1-0.2 if new/trending + 0.1 if it matched a query
 */

import { primaryType, roles as roleTags } from "./analysis.ts";
import type { Deck } from "./deck.ts";
import * as edhrec from "./edhrec.ts";
import { HttpError } from "./http.ts";
import type { CardImages } from "./scryfall.ts";
import { collection, search } from "./scryfall.ts";
import type { CardSummary } from "./scryfall.ts";
import { formatRules } from "./formats.ts";
import { textMatcher } from "./textMatch.ts";

/** Legal (or restricted) in the format; summaries cached before legalities existed fall back to commander_legal. */
function isLegal(c: CardSummary, format: string): boolean {
  const l = c.legalities && Object.keys(c.legalities).length ? c.legalities[format] : format === "commander" ? (c.commander_legal ? "legal" : "not_legal") : "legal";
  return l === "legal" || l === "restricted";
}

const BASIC_LANDS = new Set(["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"]);

export interface RecommendRequest {
  /** Format id (formats.ts); defaults to the deck's format, else commander. */
  format?: string | null;
  commanders?: string[];
  /** Needed only when there is no commander, e.g. "WB". */
  colors?: string | null;
  themes?: string[];
  /** Raw Scryfall queries (color filter added automatically). */
  queries?: string[];
  deck?: Deck | null;
  limit?: number;
  max_usd?: number | null;
  no_game_changers?: boolean;
  types?: string[];
  roles?: string[];
  /** Regex the oracle text or type line must match. */
  text?: string | null;
  new_only?: boolean;
  since?: string | null;
  include_lands?: boolean;
  budget_page?: string | null;
}

interface PoolEntry {
  name: string;
  sources: string[];
  lists: Set<string>;
  synergy: number | null;
  inclusion: number | null;
  trend_zscore: number | null;
  num_decks: number | null;
}

export interface Candidate {
  name: string;
  score: number;
  why: string[];
  in_maybeboard: boolean;
  type: string;
  type_line: string | null;
  mana_cost: string;
  cmc: number | null;
  roles: string[];
  synergy: number | null;
  inclusion: number | null;
  trend_zscore: number | null;
  usd: number | null;
  game_changer: boolean;
  released_at: string | null;
  oracle_text?: string;
  images: CardImages;
  scryfall_id: string | null;
  sources: string[];
}

function merge(pool: Map<string, PoolEntry>, e: { name: string; list?: string; lists?: string[]; synergy?: number | null; inclusion?: number | null; trend_zscore?: number | null; num_decks?: number | null }, source: string): void {
  if (!e.name || BASIC_LANDS.has(e.name)) return;
  let p = pool.get(e.name);
  if (!p) {
    p = { name: e.name, sources: [], lists: new Set(), synergy: null, inclusion: null, trend_zscore: null, num_decks: null };
    pool.set(e.name, p);
  }
  p.sources.push(source);
  for (const l of e.lists ?? (e.list ? [e.list] : [])) p.lists.add(l);
  for (const k of ["synergy", "inclusion", "trend_zscore", "num_decks"] as const) {
    const v = e[k];
    if (v != null && (p[k] == null || v > (p[k] as number))) p[k] = v;
  }
}

async function themeInto(pool: Map<string, PoolEntry>, theme: string, colors: string | null | undefined, warnings: string[]) {
  let tp: edhrec.EdhrecPage;
  try {
    tp = await edhrec.theme(theme, colors || null);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    warnings.push(`No EDHREC theme page for '${theme}' in ${colors || "all colors"} (${e.status}). Try edhrec_themes for valid slugs.`);
    return;
  }
  for (const [tag, entries] of Object.entries(tp.lists)) {
    if (tag === "newcommanders" || tag === "topcommanders") continue;
    for (const e of entries) merge(pool, e, `theme:${theme}`);
  }
}

async function buildPool(req: RecommendRequest) {
  const pool = new Map<string, PoolEntry>();
  const warnings: string[] = [];
  let meta: Record<string, unknown> = {};
  const fmt = formatRules(req.format);
  const commanders = fmt.commander ? (req.commanders ?? []) : [];
  if (!fmt.commander && (req.themes?.length ?? 0) > 0)
    warnings.push(`EDHREC themes are Commander data; ${fmt.label} candidates from them are only filtered for legality.`);
  if (commanders.length) {
    const page = await edhrec.commander(commanders, null, req.budget_page);
    meta = { edhrec_header: page.header, edhrec_decks: page.num_decks, edhrec_themes: page.themes.slice(0, 25) };
    if (!req.colors && page.color_identity) req.colors = page.color_identity.join("");
    for (const e of Object.values(page.cards)) merge(pool, e, "commander");
    for (const t of req.themes ?? []) {
      try {
        const tp = await edhrec.commander(commanders, t);
        for (const e of Object.values(tp.cards)) merge(pool, e, `commander:${t}`);
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        warnings.push(`No EDHREC page for ${commanders.join(" + ")} + theme '${t}' (${e.status}); using the theme page instead`);
        await themeInto(pool, t, req.colors, warnings);
      }
    }
  } else {
    for (const t of req.themes ?? []) await themeInto(pool, t, req.colors, warnings);
  }
  const ci = req.colors ?? "";
  const colorLimited = commanders.length > 0 || req.colors != null;
  for (const q of req.queries ?? []) {
    const full = `(${q})` + (fmt.known ? ` legal:${fmt.id}` : "") + (colorLimited ? ` id<=${ci || "C"}` : "");
    for (const c of await search(full, 150)) merge(pool, { name: c.name }, `scryfall:${q}`);
  }
  return { pool, warnings, meta };
}

/**
 * Format like Python's f"{x:.{d}f}": exact ties round to even (0.125 -> "0.12", 38.5 -> "38"), where
 * Number.toFixed rounds ties up. Keeps `why` strings identical to the Python version.
 */
export function pyFixed(x: number, digits: number): string {
  const exact = Math.abs(x).toFixed(Math.min(100, digits + 25)); // exact enough to see a true tie
  const dot = exact.indexOf(".");
  const keep = exact.slice(0, dot + 1 + digits).replace(/\.$/, "");
  const rest = exact.slice(dot + 1 + digits);
  let out = Math.abs(x).toFixed(digits);
  if (/^50*$/.test(rest)) {
    const lastDigit = Number(keep.replace(".", "").at(-1));
    if (lastDigit % 2 === 0) out = keep; // tie with an even last digit: keep it (round down)
  }
  return (x < 0 || Object.is(x, -0) ? "-" : "") + out; // Python keeps the sign: f"{-0.001:.2f}" == "-0.00"
}

export function score(c: PoolEntry & { edhrec_rank?: number | null }): [number, string[]] {
  const why: string[] = [];
  let s = 0;
  if (c.synergy != null) {
    s += c.synergy;
    why.push(`synergy ${c.synergy >= 0 ? "+" : ""}${pyFixed(c.synergy, 2)}`);
  }
  if (c.inclusion != null) {
    s += 0.6 * c.inclusion;
    why.push(`in ${pyFixed(c.inclusion * 100, 0)}% of decks`);
  }
  const themeHits = new Set(c.sources.filter((x) => x.startsWith("commander:") || x.startsWith("theme:"))).size;
  if (themeHits) {
    s += 0.15 * themeHits;
    why.push(`on ${themeHits} theme page(s)`);
  }
  if (c.lists.has("newcards") || (c.trend_zscore ?? 0) > 1) {
    const tz = c.trend_zscore ?? 0;
    s += 0.1 + Math.min(tz, 10) * 0.01;
    why.push("hot/new on EDHREC" + (tz ? ` (trend z=${pyFixed(tz, 1)})` : ""));
  }
  if (c.sources.some((x) => x.startsWith("scryfall:"))) {
    s += 0.1;
    why.push("matches search");
  }
  if (c.synergy == null && c.inclusion == null) {
    const rank = c.edhrec_rank || 30000;
    const pop = Math.max(0, 1 - Math.log10(rank) / Math.log10(30000));
    s += 0.3 * pop;
    why.push(`global EDHREC rank #${rank}`);
  }
  return [Math.round(s * 1e4) / 1e4, why];
}

export async function recommend(req: RecommendRequest) {
  req.format ??= req.deck?.format ?? "commander";
  const fmt = formatRules(req.format);
  if (!fmt.commander) req.commanders = [];
  else if (req.deck && !req.commanders?.length) req.commanders = [...req.deck.commanders];
  const { pool, warnings, meta } = await buildPool(req);
  if (!pool.size) {
    const hint = fmt.commander ? "Empty pool: give a commander, themes, or queries." : `Empty pool: EDHREC has no ${fmt.label} data, so give Scryfall queries (e.g. --query 'o:"draw a card"').`;
    return { candidates: [] as Candidate[], warnings: warnings.length ? warnings : [hint], ...meta };
  }

  const { found: cards, missing } = await collection(pool.keys());
  const inDeck = new Set(req.deck ? [...req.deck.commanders, ...Object.keys(req.deck.boards.mainboard)] : []);
  const maybe = new Set(req.deck ? Object.keys(req.deck.boards.maybeboard) : []);
  const colorLimited = (req.commanders?.length ?? 0) > 0 || req.colors != null;
  const ci = colorLimited ? new Set(req.colors ?? "") : null;
  const textMatches = req.text ? textMatcher(req.text) : null; // linear time: never a raw regex (textMatch.ts)
  const includeLands = req.include_lands ?? true;

  const out: Candidate[] = [];
  for (const [name, p] of pool) {
    const c = cards[name];
    if (!c || inDeck.has(name) || inDeck.has(c.name)) continue;
    if (fmt.known && !isLegal(c, fmt.id)) continue;
    if (ci && !c.color_identity.every((x) => ci.has(x))) continue;
    if (req.max_usd != null && (c.usd ?? 0) > req.max_usd) continue;
    if (req.no_game_changers && c.game_changer) continue;
    const ptype = primaryType(c);
    if (!includeLands && ptype === "Land") continue;
    if (req.types?.length && !req.types.some((t) => (c.type_line ?? "").toLowerCase().includes(t.toLowerCase()))) continue;
    const r = roleTags(c);
    if (req.roles?.length && !req.roles.some((x) => r.includes(x))) continue;
    if (textMatches && !(textMatches(c.oracle_text ?? "") || textMatches(c.type_line ?? ""))) continue;
    if (req.since && (c.released_at ?? "") < req.since) continue;
    if (req.new_only && !p.lists.has("newcards") && !req.since) continue;
    const [sc, why] = score({ ...p, edhrec_rank: c.edhrec_rank });
    out.push({
      name: c.name, score: sc, why, in_maybeboard: maybe.has(name), type: ptype, type_line: c.type_line, mana_cost: c.mana_cost,
      cmc: c.cmc, roles: r, synergy: p.synergy, inclusion: p.inclusion, trend_zscore: p.trend_zscore, usd: c.usd,
      game_changer: c.game_changer, released_at: c.released_at, oracle_text: c.oracle_text, images: c.images,
      scryfall_id: c.scryfall_id, sources: [...new Set(p.sources)].sort(),
    });
  }
  out.sort((a, b) => b.score - a.score);
  if (missing.length) warnings.push(`Could not resolve on Scryfall: ${missing.slice(0, 10).join(", ")}`);
  return { ...meta, color_identity: req.colors ?? null, pool_size: pool.size, warnings, candidates: out.slice(0, req.limit ?? 60) };
}

/** Commanders for a mechanic/theme via EDHREC theme pages and a Scryfall oracle search. */
export async function findCommanders(opts: { text?: string | null; colors?: string | null; theme?: string | null; limit?: number } = {}) {
  const { text, colors, theme, limit = 25 } = opts;
  const result: { edhrec: Array<{ name: string; theme_decks: number | null; list: string }>; scryfall: unknown[]; warning?: string } = { edhrec: [], scryfall: [] };
  if (theme) {
    try {
      const tp = await edhrec.theme(theme, colors);
      for (const tag of ["topcommanders", "newcommanders"])
        for (const e of tp.lists[tag] ?? []) result.edhrec.push({ name: e.name, theme_decks: e.num_decks, list: tag });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      result.warning = `No EDHREC theme page '${theme}' (${e.status})`;
    }
  }
  if (text || colors) {
    const q = "is:commander legal:commander" + (text ? ` (${text})` : "") + (colors ? ` id<=${colors}` : "");
    for (const c of await search(q, limit))
      result.scryfall.push({ name: c.name, mana_cost: c.mana_cost, type_line: c.type_line, color_identity: c.color_identity, oracle_text: c.oracle_text, edhrec_rank: c.edhrec_rank, usd: c.usd });
  }
  result.edhrec = result.edhrec.slice(0, limit);
  return result;
}
