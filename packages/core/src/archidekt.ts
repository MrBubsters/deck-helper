/**
 * Archidekt import adapter (read-only).
 *
 * Archidekt serves the JSON its own site renders at GET https://archidekt.com/api/decks/<id>/.
 * Staff describe it as open for reading but undocumented and unsupported, and ask that anyone
 * republishing pulled data link back. There is no supported third-party write path.
 *
 * Categories -> boards:  "Commander" -> commanders; categories with includedInDeck == false -> maybeboard;
 * "Sideboard" -> sideboard; everything else -> mainboard. Other categories become blocks (tags).
 */

import { config } from "./config.ts";
import { Deck } from "./deck.ts";
import { getJson } from "./http.ts";

export const API = "https://archidekt.com/api";
export const SITE = "https://archidekt.com";

/** deckFormat ids seen on Archidekt (3 = Commander/EDH), mapped to our format ids (formats.ts). */
export const FORMATS: Record<number, string> = {
  1: "standard", 2: "modern", 3: "commander", 4: "legacy", 5: "vintage", 6: "pauper", 7: "custom", 8: "oathbreaker",
  9: "pioneer", 10: "standardbrawl", 11: "historic", 12: "paupercommander", 13: "gladiator", 14: "premodern", 15: "alchemy", 16: "explorer",
  17: "brawl",
};

/** Accept an Archidekt URL (.../decks/12345/slug) or a bare id. */
export function deckId(ref: string): string {
  const m = /archidekt\.com\/(?:api\/)?decks\/(\d+)/.exec(ref);
  return m ? m[1] : ref.trim().replace(/\/+$/, "");
}
export const deckUrl = (id: string) => `${SITE}/decks/${id}`;

type Raw = any;

export async function fetchDeck(ref: string) {
  const id = deckId(ref);
  const raw: Raw = await getJson(`${API}/decks/${id}/`, { ttl: config.ttlArchidekt });
  const cats = new Map<string, Raw>((raw.categories ?? []).map((c: Raw) => [c.name, c]));
  const included = (n: string) => cats.get(n)?.includedInDeck ?? true;
  const commanders: string[] = [];
  const boards: Record<"mainboard" | "sideboard" | "maybeboard", Record<string, number>> = { mainboard: {}, sideboard: {}, maybeboard: {} };
  const tags: Record<string, string[]> = {};
  for (const entry of raw.cards ?? []) {
    const name: string | undefined = entry.card?.oracleCard?.name;
    if (!name) continue;
    const qty = Number(entry.quantity ?? 1);
    const names: string[] = entry.categories ?? [];
    if (names.every(included)) for (const n of names) if (n !== "Commander" && n !== "Sideboard") (tags[n] ??= []).push(name);
    if (names.includes("Commander")) {
      if (!commanders.includes(name)) commanders.push(name);
      continue;
    }
    const target = names.some((n) => !included(n)) ? "maybeboard" : names.includes("Sideboard") ? "sideboard" : "mainboard";
    boards[target][name] = (boards[target][name] ?? 0) + qty;
  }
  return {
    id,
    name: (raw.name ?? null) as string | null,
    format: FORMATS[raw.deckFormat] ?? "commander",
    owner: (raw.owner?.username ?? null) as string | null,
    updated: (raw.updatedAt ?? null) as string | null,
    url: deckUrl(id),
    commanders,
    boards,
    tags,
  };
}

/** Import an Archidekt deck as a new local Deck (not saved). */
export async function pull(ref: string, opts: { slug?: string; name?: string } = {}): Promise<Deck> {
  const d = await fetchDeck(ref);
  const deck = new Deck({ name: opts.name || d.name || `archidekt-${d.id}`, slug: opts.slug, commanders: d.commanders, format: d.format, boards: d.boards });
  deck.sources = { archidekt: d.url };
  deck.blocks = Object.entries(d.tags).map(([name, cards]) => ({ name, purpose: "", cards, suggested: false }));
  deck.remote = { commanders: Object.fromEntries(deck.commanders.map((c) => [c, 1])), ...structuredClone(deck.boards) };
  deck.log("import", [], "all", `imported from ${d.url}`);
  return deck;
}
