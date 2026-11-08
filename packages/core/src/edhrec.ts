/**
 * EDHREC client (unofficial JSON at json.edhrec.com: the same data the site renders; not a public API).
 *
 * Card entries ("cardviews"):
 *   num_decks / potential_decks -> inclusion rate among decks that could play it
 *   synergy        -> how much more this commander plays it than the color identity at large (-1..1)
 *   lift           -> inclusion here / inclusion in general (>1 = over-represented)
 *   trend_zscore   -> how fast it is rising (on "newcards"/trending entries)
 *
 * List tags on commander pages: newcards, highsynergycards, topcards, highliftcards, gamechangers,
 * creatures, instants, sorceries, utilityartifacts, enchantments, planeswalkers, utilitylands,
 * manaartifacts, lands.
 */

import { config } from "./config.ts";
import { HttpError, getJson } from "./http.ts";

export const BASE = "https://json.edhrec.com/pages";

export const COLOR_SLUGS: Record<string, string> = {
  "": "colorless", C: "colorless",
  W: "mono-white", U: "mono-blue", B: "mono-black", R: "mono-red", G: "mono-green",
  WU: "azorius", UB: "dimir", BR: "rakdos", RG: "gruul", WG: "selesnya",
  WB: "orzhov", UR: "izzet", BG: "golgari", WR: "boros", UG: "simic",
  WUB: "esper", UBR: "grixis", BRG: "jund", WRG: "naya", WUG: "bant",
  WBG: "abzan", WUR: "jeskai", UBG: "sultai", WBR: "mardu", URG: "temur",
  UBRG: "glint-eye", WBRG: "dune-brood", WURG: "ink-treader",
  WUBG: "witch-maw", WUBR: "yore-tiller", WUBRG: "five-color",
};

/** Canonical WUBRG order: "RB" -> "BR". */
export const colorKey = (colors: Iterable<string> | string): string => {
  const set = new Set(colors);
  return [..."WUBRG"].filter((c) => set.has(c)).join("");
};

/** EDHREC slugs use the front face only for MDFCs/split commanders, ASCII, no apostrophes or commas. */
export function slugify(name: string): string {
  return name
    .split(" // ")[0]
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .toLowerCase()
    .replaceAll("'", "")
    .replaceAll(",", "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const commanderSlug = (commanders: string[]) => commanders.map(slugify).join("-");

export interface EdhrecCard {
  name: string;
  list: string;
  synergy: number | null;
  inclusion: number | null;
  num_decks: number | null;
  potential_decks: number | null;
  lift: number | null;
  trend_zscore: number | null;
}
export interface EdhrecCardMerged extends EdhrecCard {
  lists: string[];
}
export interface ThemeLink {
  theme: string;
  slug: string;
  count: number;
}
export interface EdhrecPage {
  slug: string;
  header: string | null;
  num_decks: number | null;
  color_identity: string[] | null;
  themes: ThemeLink[];
  lists: Record<string, EdhrecCard[]>;
  cards: Record<string, EdhrecCardMerged>;
}

type Raw = any; // EDHREC's page JSON is large and loosely structured; we read a few fields defensively.

const page = (path: string): Promise<Raw> => getJson(`${BASE}/${path}.json`, { ttl: config.ttlEdhrec });

function cardlists(p: Raw): Record<string, Raw[]> {
  const out: Record<string, Raw[]> = {};
  for (const l of p?.container?.json_dict?.cardlists ?? []) out[l.tag || String(l.header ?? "").toLowerCase()] = l.cardviews ?? [];
  return out;
}

function normCard(cv: Raw, tag: string): EdhrecCard {
  const nd = cv.num_decks, pd = cv.potential_decks;
  return {
    name: cv.name,
    list: tag,
    synergy: cv.synergy ?? null,
    inclusion: nd && pd ? Math.round((nd / pd) * 1e4) / 1e4 : null,
    num_decks: nd ?? null,
    potential_decks: pd ?? null,
    lift: cv.lift ?? null,
    trend_zscore: cv.trend_zscore ?? null,
  };
}

const MERGE_KEYS = ["synergy", "inclusion", "num_decks", "potential_decks", "lift", "trend_zscore"] as const;

function digest(p: Raw, slug: string): EdhrecPage {
  const lists: Record<string, EdhrecCard[]> = {};
  for (const [tag, cvs] of Object.entries(cardlists(p))) lists[tag] = cvs.map((cv) => normCard(cv, tag));
  const cards: Record<string, EdhrecCardMerged> = {};
  for (const [tag, entries] of Object.entries(lists)) {
    for (const e of entries) {
      if (!e.name) continue;
      const prev = cards[e.name];
      if (!prev) {
        cards[e.name] = { ...e, lists: [tag] };
        continue;
      }
      prev.lists.push(tag);
      for (const k of MERGE_KEYS) if (prev[k] == null && e[k] != null) prev[k] = e[k];
    }
  }
  const card = p?.container?.json_dict?.card ?? {};
  return {
    slug,
    header: p?.header ?? null,
    num_decks: card.num_decks ?? null,
    color_identity: card.color_identity ?? null,
    themes: (p?.panels?.taglinks ?? []).map((t: Raw) => ({ theme: t.value, slug: t.slug, count: t.count })),
    lists,
    cards,
  };
}

/** Commander page, optionally narrowed by theme slug (e.g. "tokens") or budget ("budget" / "expensive"). */
export async function commander(commanders: string[] | string, theme?: string | null, budget?: string | null): Promise<EdhrecPage> {
  const cmdrs = typeof commanders === "string" ? [commanders] : commanders;
  const slug = commanderSlug(cmdrs);
  let path = `commanders/${slug}` + (theme ? `/${slugify(theme)}` : "") + (budget ? `/${budget}` : "");
  try {
    return digest(await page(path), slug);
  } catch (e) {
    // partner pairs are listed in one order only
    if (e instanceof HttpError && (e.status === 403 || e.status === 404) && cmdrs.length === 2) {
      path = path.replace(slug, commanderSlug([...cmdrs].reverse()));
      return digest(await page(path), slug);
    }
    throw e;
  }
}

/** Theme ("tag") page, optionally restricted to a color identity ("BR" or "rakdos"). */
export async function theme(themeSlug: string, colors?: string | string[] | null): Promise<EdhrecPage> {
  let path = `tags/${slugify(themeSlug)}`;
  if (colors && colors.length) {
    const list = typeof colors === "string" ? [...colors] : colors;
    const isLetters = list.every((c) => "WUBRGC".includes(c));
    path += `/${isLetters ? COLOR_SLUGS[colorKey(list)] : String(colors)}`;
  }
  return digest(await page(path), themeSlug);
}

export async function listThemes(limit = 500): Promise<Array<{ theme: string; slug: string; num_decks: number | null }>> {
  const out = [];
  for (const cvs of Object.values(cardlists(await page("tags"))))
    for (const cv of cvs) out.push({ theme: cv.name, slug: String(cv.url ?? "").split("/").pop() ?? "", num_decks: cv.num_decks ?? null });
  return out.slice(0, limit);
}

/** EDHREC's average decklist: {commander, cards: {section: [[name, qty], ...]}}. */
export async function averageDeck(commanders: string[] | string, budget?: string | null) {
  const cmdrs = typeof commanders === "string" ? [commanders] : commanders;
  const deck = (await page(`average-decks/${commanderSlug(cmdrs)}` + (budget ? `/${budget}` : ""))).deck ?? {};
  return { commander: deck.commander ?? null, cards: (deck.cards ?? {}) as Record<string, Array<[string, number]>> };
}

export async function combos(commanders: string[] | string, limit = 25) {
  const cmdrs = typeof commanders === "string" ? [commanders] : commanders;
  const p = await page(`combos/${commanderSlug(cmdrs)}`);
  return (p?.container?.json_dict?.cardlists ?? []).slice(0, limit).map((l: Raw) => ({
    cards: (l.cardviews ?? []).map((cv: Raw) => cv.name),
    results: l.combo?.results ?? [],
    decks: l.combo?.count ?? null,
    percentage: l.combo?.percentage ?? null,
  }));
}

/** Small view for printing: list name -> top entries. */
export function summarizePage(d: EdhrecPage, perList = 15) {
  return {
    header: d.header,
    num_decks: d.num_decks,
    themes: d.themes.slice(0, 20),
    lists: Object.fromEntries(Object.entries(d.lists).map(([tag, e]) => [tag, e.slice(0, perList)])),
  };
}
