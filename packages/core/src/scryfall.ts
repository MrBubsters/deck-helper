/**
 * Scryfall client (https://scryfall.com/docs/api).
 *
 * Every card is reduced to a compact `CardSummary` that is cheap for an agent to read and is what the
 * web UI renders. Summaries are cached per card name (and per face name) for TTL_SCRYFALL.
 *
 * A card looked up by name is its cheapest printing (Scryfall's own default is the newest one, which is often
 * pricier or has no price yet). `printings` lists the others and `withPrinting` shows a card as one of them.
 */

import { config } from "./config.ts";
import { HttpError, cache, getJson, requestJson } from "./http.ts";

export const API = "https://api.scryfall.com";

export interface CardImages {
  small: string | null;
  normal: string | null;
  art_crop: string | null;
  back?: string | null;
}

export interface CardSummary {
  scryfall_id: string | null;
  images: CardImages;
  name: string;
  mana_cost: string;
  cmc: number | null;
  type_line: string | null;
  oracle_text: string;
  power: string | null;
  toughness: string | null;
  colors: string[];
  color_identity: string[];
  keywords: string[];
  commander_legal: boolean;
  /** Scryfall legality per format key ("legal", "not_legal", "restricted", "banned"). */
  legalities: Record<string, string>;
  /** Mana symbols the card can produce (W/U/B/R/G/C), from Scryfall; [] when none (fetchlands, most spells). */
  produced_mana: string[];
  game_changer: boolean;
  edhrec_rank: number | null;
  usd: number | null;
  released_at: string | null;
  set: string | null;
  set_name: string | null;
  collector_number: string | null;
  rarity: string | null;
  scryfall_uri: string | null;
  oracle_id: string | null;
  layout: string | null;
  /** Tokens (and emblems) this card makes, from Scryfall's related cards; look them up with `byIds`. */
  tokens: { id: string; name: string }[];
}

/** The subset of a Scryfall card object we read. */
export interface ScryfallCard {
  id?: string;
  oracle_id?: string;
  name: string;
  mana_cost?: string;
  cmc?: number;
  type_line?: string;
  oracle_text?: string;
  power?: string;
  toughness?: string;
  colors?: string[];
  color_identity?: string[];
  keywords?: string[];
  legalities?: Record<string, string>;
  produced_mana?: string[];
  game_changer?: boolean;
  edhrec_rank?: number;
  prices?: Record<string, string | null>;
  released_at?: string;
  set?: string;
  set_name?: string;
  collector_number?: string;
  finishes?: string[];
  rarity?: string;
  scryfall_uri?: string;
  layout?: string;
  image_uris?: Record<string, string>;
  card_faces?: Array<{ name?: string; mana_cost?: string; oracle_text?: string; image_uris?: Record<string, string> }>;
  all_parts?: Array<{ id?: string; component?: string; name?: string; type_line?: string }>;
}

// Bump when the summary shape changes so stale cached summaries are not reused.
const CARD_KEY = "card6:"; // bumped when CardSummary gains fields (card3: legalities, card4: produced_mana, card5: tokens, card6: cheapest printing, set_name, collector_number)
const ID_KEY = "cardid6:"; // the same summaries by Scryfall id (tokens share names, so they are looked up by id)

function oracleText(card: ScryfallCard): string {
  if (card.oracle_text != null) return card.oracle_text;
  return (card.card_faces ?? []).map((f) => `${f.name}: ${f.oracle_text ?? ""}`).join("\n//\n");
}

function manaCost(card: ScryfallCard): string {
  if (card.mana_cost) return card.mana_cost;
  return (card.card_faces ?? []).filter((f) => f.mana_cost).map((f) => f.mana_cost).join(" // ");
}

/** Hotlinkable Scryfall image URLs. Multi-faced cards keep the back face separately. */
function images(card: ScryfallCard): CardImages {
  const faces = card.card_faces ?? [];
  const uris = card.image_uris ?? faces[0]?.image_uris ?? {};
  const out: CardImages = { small: uris.small ?? null, normal: uris.normal ?? null, art_crop: uris.art_crop ?? null };
  if (faces.length > 1 && faces[1].image_uris) out.back = faces[1].image_uris.normal ?? null;
  return out;
}

function price(v: string | null | undefined): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** What one copy of this printing costs: nonfoil, else foil, else etched (a $0.00 price counts as missing). */
function printingPrice(card: ScryfallCard): number | null {
  const prices = card.prices ?? {};
  return price(prices.usd) || price(prices.usd_foil) || price(prices.usd_etched);
}

export function summarize(card: ScryfallCard): CardSummary {
  return {
    scryfall_id: card.id ?? null,
    images: images(card),
    name: card.name,
    mana_cost: manaCost(card),
    cmc: card.cmc ?? null,
    type_line: card.type_line ?? null,
    oracle_text: oracleText(card),
    power: card.power ?? null,
    toughness: card.toughness ?? null,
    colors: card.colors ?? [],
    color_identity: card.color_identity ?? [],
    keywords: card.keywords ?? [],
    commander_legal: card.legalities?.commander === "legal",
    legalities: card.legalities ?? {},
    produced_mana: card.produced_mana ?? [],
    game_changer: Boolean(card.game_changer),
    edhrec_rank: card.edhrec_rank ?? null,
    usd: printingPrice(card),
    released_at: card.released_at ?? null,
    set: card.set ?? null,
    set_name: card.set_name ?? null,
    collector_number: card.collector_number ?? null,
    rarity: card.rarity ?? null,
    scryfall_uri: card.scryfall_uri ?? null,
    oracle_id: card.oracle_id ?? null,
    layout: card.layout ?? null,
    tokens: (card.all_parts ?? []).filter((p) => p.component === "token" && p.id && p.id !== card.id).map((p) => ({ id: p.id!, name: p.name ?? "" })),
  };
}

function remember(card: ScryfallCard): CardSummary {
  const s = summarize(card);
  const names = new Set([card.name, ...(card.card_faces ?? []).map((f) => f.name).filter((n): n is string => !!n)]);
  for (const n of names) cache().put(`${CARD_KEY}${n.toLowerCase()}`, s);
  return s;
}

const cached = (name: string) => cache().get<CardSummary>(`${CARD_KEY}${name.toLowerCase()}`, config.ttlScryfall);

/** One page-following Scryfall search, as raw cards. No results (404) is an empty list. */
async function searchCards(query: string, opts: { limit: number; order: string; unique: string; dir?: string }): Promise<ScryfallCard[]> {
  const out: ScryfallCard[] = [];
  let url: string | null = `${API}/cards/search`;
  let params: Record<string, string> | undefined = { q: query, order: opts.order, unique: opts.unique, ...(opts.dir && { dir: opts.dir }) };
  while (url && out.length < opts.limit) {
    let page: { data?: ScryfallCard[]; has_more?: boolean; next_page?: string };
    try {
      page = await getJson(url, { params, ttl: config.ttlScryfall });
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return out; // no results
      throw e;
    }
    out.push(...(page.data ?? []));
    url = page.has_more ? (page.next_page ?? null) : null;
    params = undefined; // next_page already carries the query string
  }
  return out.slice(0, opts.limit);
}

/** Scryfall cuts a query off near 1000 characters, so name lists are sent in pieces below that. */
const QUERY_BUDGET = 900;
/** Search keyword that makes Scryfall show each card as its cheapest (USD) tournament-legal printing. */
const CHEAPEST = "prefer:usd-low";

/**
 * Swap each card for its cheapest printing when that costs less (or the given printing has no price). Cards Scryfall
 * finds no cheaper priced printing for, and all of them when the lookup fails, stay as given.
 */
async function cheapest(cards: ScryfallCard[]): Promise<ScryfallCard[]> {
  const terms = [...new Set(cards.map((c) => c.name))].filter((n) => !n.includes('"')).map((n) => `!"${n}"`);
  const queries: string[][] = [];
  let length = Infinity;
  for (const term of terms) {
    if (length + term.length + 4 > QUERY_BUDGET) {
      queries.push([]);
      length = CHEAPEST.length + 3;
    }
    queries.at(-1)!.push(term);
    length += term.length + 4;
  }
  const byName = new Map<string, ScryfallCard>();
  for (const query of queries) {
    try {
      for (const c of await searchCards(`(${query.join(" or ")}) ${CHEAPEST}`, { limit: 350, order: "name", unique: "cards" })) byName.set(c.name.toLowerCase(), c);
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500 || e.status === 429) throw e; // Scryfall is down: fail like the name lookup would
      // a query Scryfall rejects (a name it cannot parse): these cards keep the printing they have
    }
  }
  return cards.map((card) => {
    const low = byName.get(card.name.toLowerCase());
    const lowPrice = low && low.oracle_id === card.oracle_id ? printingPrice(low) : null;
    const cardPrice = printingPrice(card);
    return low && lowPrice != null && (cardPrice == null || lowPrice < cardPrice) ? low : card;
  });
}

/** Look up one card by name (exact, or fuzzy for typos). */
export async function named(name: string, fuzzy = false): Promise<CardSummary> {
  const hit = cached(name);
  if (hit) return hit;
  const card = await getJson<ScryfallCard>(`${API}/cards/named`, { params: { [fuzzy ? "fuzzy" : "exact"]: name }, ttl: config.ttlScryfall });
  return remember((await cheapest([card]))[0]);
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * Resolve a Scryfall URL (a card image such as cards.scryfall.io/.../<id>.webp, or a scryfall.com/card/<set>/<num> page)
 * or an EDHREC card page (edhrec.com/cards/<slug>) to a card. Only those hosts are accepted, and the API URL is built from the parsed parts, never from the input.
 * Returns null when the URL is not a Scryfall card link.
 */
export async function fromUrl(raw: string): Promise<CardSummary | null> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  let path: string | null = null;
  if (u.hostname === "cards.scryfall.io") {
    const id = u.pathname.match(UUID)?.[0];
    if (id) path = `/cards/${id.toLowerCase()}`;
  } else if (u.hostname === "scryfall.com" || u.hostname === "www.scryfall.com") {
    const m = u.pathname.match(/^\/card\/([a-z0-9]{2,6})\/([a-z0-9★†-]{1,12})(?:\/|$)/i);
    if (m) path = `/cards/${m[1].toLowerCase()}/${encodeURIComponent(m[2])}`;
  }
  if (!path && (u.hostname === "edhrec.com" || u.hostname === "www.edhrec.com")) {
    // EDHREC card/commander pages: /cards/sanctum-lurker. Slugs drop punctuation, so look the name up fuzzily.
    const slug = u.pathname.match(/^\/(?:cards|commanders)\/([a-z0-9-]{2,120})\/?$/i)?.[1];
    if (!slug) return null;
    return named(slug.replace(/-/g, " "), true).catch(() => null);
  }
  if (!path) return null;
  // The link names one printing; the card it stands for is looked up by name, like every other card.
  const linked = await getJson<ScryfallCard>(`${API}${path}`, { ttl: config.ttlScryfall });
  return cached(linked.name) ?? remember((await cheapest([linked]))[0]);
}

/**
 * Resolve many card names at once (75 per request), with a fuzzy second chance for typos and
 * split-card spellings. Returns found summaries keyed by the *requested* name, plus names not found.
 */
export async function collection(names: Iterable<string>): Promise<{ found: Record<string, CardSummary>; missing: string[] }> {
  const wanted = [...new Set([...names].filter(Boolean))];
  const found: Record<string, CardSummary> = {};
  const todo: string[] = [];
  for (const n of wanted) {
    const hit = cached(n);
    if (hit) found[n] = hit;
    else todo.push(n);
  }
  const missing: string[] = [];
  for (let i = 0; i < todo.length; i += 75) {
    const chunk = todo.slice(i, i + 75);
    const resp = await requestJson<{ data?: ScryfallCard[] }>("POST", `${API}/cards/collection`, {
      body: { identifiers: chunk.map((n) => ({ name: n })) },
    });
    const byName = new Map<string, ScryfallCard>();
    for (const card of await cheapest(resp.data ?? [])) {
      remember(card);
      byName.set(card.name.toLowerCase(), card);
      for (const f of card.card_faces ?? []) if (f.name && !byName.has(f.name.toLowerCase())) byName.set(f.name.toLowerCase(), card);
    }
    for (const n of chunk) {
      const card = byName.get(n.toLowerCase());
      if (card) found[n] = summarize(card);
      else missing.push(n);
    }
  }
  const stillMissing: string[] = [];
  for (const n of missing) {
    try {
      found[n] = await named(n, true);
    } catch (e) {
      if (e instanceof HttpError) stillMissing.push(n);
      else throw e;
    }
  }
  return { found, missing: stillMissing };
}

/** Look up cards by Scryfall id (75 per request), e.g. the tokens in a summary's `tokens`. Unknown ids are left out. */
export async function byIds(ids: Iterable<string>): Promise<Record<string, CardSummary>> {
  const wanted = [...new Set([...ids].filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
  const out: Record<string, CardSummary> = {};
  const todo: string[] = [];
  for (const id of wanted) {
    const hit = cache().get<CardSummary>(`${ID_KEY}${id}`, config.ttlScryfall);
    if (hit) out[id] = hit;
    else todo.push(id);
  }
  for (let i = 0; i < todo.length; i += 75) {
    const resp = await requestJson<{ data?: ScryfallCard[] }>("POST", `${API}/cards/collection`, {
      body: { identifiers: todo.slice(i, i + 75).map((id) => ({ id })) },
    });
    for (const card of resp.data ?? []) {
      if (!card.id) continue;
      const s = summarize(card);
      cache().put(`${ID_KEY}${card.id.toLowerCase()}`, s);
      out[card.id.toLowerCase()] = s;
    }
  }
  return out;
}

/**
 * Search keywords that can narrow which printings match (set, rarity, frame, price, ...). Under such a filter the
 * cheapest match may not be the card's cheapest printing, so those results are not cached under the card's name.
 */
const PRINTING_FILTER =
  /(?:^|[\s(-])(?:s|e|set|edition|cn|number|b|block|st|r|rarity|is|not|has|border|frame|stamp|wm|watermark|a|artist|ft|flavor|art|atag|arttag|year|date|new|lang|language|in|usd|eur|tix|game|prints|sets|papersets)\s*(?::|[<>]=?|=|!=)/i;

/**
 * Full Scryfall search syntax (https://scryfall.com/docs/syntax), ordered by EDHREC rank by default. Each card is its
 * cheapest printing unless the query picks printings itself (`prefer:` or a `unique` other than "cards").
 */
export async function search(query: string, limit = 175, order = "edhrec", unique = "cards"): Promise<CardSummary[]> {
  const picksPrintings = unique !== "cards" || /\bprefer:/i.test(query);
  const cards = await searchCards(picksPrintings ? query : `${query} ${CHEAPEST}`, { limit, order, unique });
  return cards.map(picksPrintings || PRINTING_FILTER.test(query) ? summarize : remember);
}

/** One printing of a card, as the printing picker lists it. */
export interface Printing {
  scryfall_id: string;
  set: string;
  set_name: string;
  collector_number: string;
  released_at: string | null;
  /** Nonfoil price, else foil, else etched; null when Scryfall has no price. */
  usd: number | null;
  /** "nonfoil", "foil", "etched". */
  finishes: string[];
  image: string | null;
}

/**
 * Paper printings of a card (exact name), cheapest first and unpriced last; the newest 350 for cards with more.
 * Memorabilia (gold-bordered World Championship decks, 30th Anniversary, Collectors' Edition) is left out: it is not
 * tournament legal, and `prefer:usd-low` (the default printing) skips it too.
 */
export async function printings(name: string): Promise<Printing[]> {
  if (name.includes('"')) return [];
  const cards = await searchCards(`!"${name}" game:paper -is:oversized -st:memorabilia`, { limit: 350, order: "released", dir: "desc", unique: "prints" });
  return cards
    .filter((c) => c.id && c.name.toLowerCase() === name.toLowerCase())
    .map((c) => ({
      scryfall_id: c.id!, set: c.set ?? "", set_name: c.set_name ?? "", collector_number: c.collector_number ?? "", released_at: c.released_at ?? null,
      usd: printingPrice(c), finishes: c.finishes ?? [], image: images(c).small,
    }))
    .sort((a, b) => (a.usd ?? Infinity) - (b.usd ?? Infinity));
}

/** `card` shown as another of its printings: that printing's id, art, set, rarity and price; the rules text and legality stay the card's. */
export function withPrinting(card: CardSummary, printing: CardSummary): CardSummary {
  if (printing.oracle_id !== card.oracle_id) return card;
  const { scryfall_id, images, usd, released_at, set, set_name, collector_number, rarity, scryfall_uri } = printing;
  return { ...card, scryfall_id, images, usd, released_at, set, set_name, collector_number, rarity, scryfall_uri };
}

export async function autocomplete(partial: string): Promise<string[]> {
  return (await getJson<{ data: string[] }>(`${API}/cards/autocomplete`, { params: { q: partial }, ttl: config.ttlScryfall })).data;
}
