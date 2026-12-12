/**
 * Moxfield integration.
 *
 * Moxfield has no public API. api2.moxfield.com sits behind Cloudflare and rejects unknown clients.
 * Moxfield support does hand out approved User-Agent strings; set MOXFIELD_USER_AGENT and the read
 * calls below work. Never spoof a browser to get around the bot protection.
 *
 * Without that, use the text path, which always works:
 *   pull: export the deck as text on Moxfield and import it (with the deck URL as source)
 *   push: publishPlan() gives the full bulk-edit text + the diff since the last sync; paste it into
 *         Moxfield's Bulk Edit (by the user, or an agent driving the user's own logged-in browser).
 */

import { config } from "./config.ts";
import { Deck, diffBoards } from "./deck.ts";
import { HttpError, getJson } from "./http.ts";
import { normalizeFormat } from "./formats.ts";

export const API = "https://api2.moxfield.com";
export const SITE = "https://moxfield.com";

export class MoxfieldUnavailable extends Error {
  override name = "MoxfieldUnavailable";
}

export function publicId(ref: string): string {
  const m = /moxfield\.com\/decks\/([A-Za-z0-9_-]+)/.exec(ref);
  return m ? m[1] : ref.trim();
}
export const deckUrl = (id: string) => `${SITE}/decks/${id}`;

async function get(path: string, params?: Record<string, string | number>): Promise<any> {
  if (!config.moxfieldUserAgent)
    throw new MoxfieldUnavailable(
      "Moxfield API access needs an approved User-Agent from Moxfield (set MOXFIELD_USER_AGENT). " +
        "Meanwhile, export the deck from Moxfield as text and import that.",
    );
  try {
    return await getJson(`${API}${path}`, { params, headers: { "User-Agent": config.moxfieldUserAgent }, ttl: config.ttlMoxfield });
  } catch (e) {
    if (e instanceof HttpError && e.status === 403)
      throw new MoxfieldUnavailable("Moxfield returned 403 (Cloudflare). MOXFIELD_USER_AGENT may be missing or not approved.");
    throw e;
  }
}

export async function userDecks(username = config.moxfieldUsername) {
  if (!username) throw new Error("Pass a username or set MOXFIELD_USERNAME");
  const out = [];
  for (let page = 1; ; page++) {
    const resp = await get(`/v2/users/${username}/decks`, { pageNumber: page, pageSize: 100 });
    for (const d of resp.data ?? [])
      out.push({ public_id: d.publicId, name: d.name, format: d.format, updated: d.lastUpdatedAtUtc, url: d.publicUrl || deckUrl(d.publicId ?? "") });
    if (page >= (resp.totalPages ?? 1)) return out;
  }
}

/** Both v2 ({name: {quantity, card}}) and v3 ({count, cards: {id: {quantity, card}}}) board shapes. */
function boardCards(board: any): Record<string, number> {
  const out: Record<string, number> = {};
  if (!board || typeof board !== "object") return out;
  for (const e of Object.values<any>(board.cards ?? board)) {
    if (!e || typeof e !== "object" || !e.card) continue;
    out[e.card.name] = (out[e.card.name] ?? 0) + Number(e.quantity ?? 1);
  }
  return out;
}

export async function fetchDeck(ref: string) {
  const id = publicId(ref);
  const raw = await get(`/v3/decks/all/${id}`);
  const boards = raw.boards ?? raw; // v3 nests under "boards"; v2 is top-level
  return {
    public_id: id,
    name: (raw.name ?? null) as string | null,
    format: (raw.format ?? null) as string | null,
    commanders: Object.keys(boardCards(boards.commanders)),
    boards: {
      mainboard: boardCards(boards.mainboard),
      sideboard: { ...boardCards(boards.sideboard), ...boardCards(boards.companions) },
      maybeboard: boardCards(boards.maybeboard),
    },
  };
}

/** Fetch a Moxfield deck (approved UA only). Local edits are overwritten; the sync snapshot is updated. */
export async function pull(ref: string, slug?: string): Promise<Deck> {
  const d = await fetchDeck(ref);
  let deck: Deck | undefined;
  if (slug) {
    try { deck = await Deck.load(slug); } catch { deck = undefined; }
  }
  deck ??= new Deck({ name: d.name || d.public_id, slug });
  deck.name = d.name || deck.name;
  deck.format = normalizeFormat(d.format) ?? (d.format || deck.format);
  deck.moxfieldId = d.public_id;
  deck.sources.moxfield = deckUrl(d.public_id);
  deck.commanders = d.commanders;
  deck.boards = d.boards;
  deck.remote = { commanders: Object.fromEntries(d.commanders.map((c) => [c, 1])), ...structuredClone(d.boards) };
  deck.log("pull", [], "all", `pulled from ${deckUrl(d.public_id)}`);
  return deck;
}

/** What must change on the host to match the local deck, plus the bulk-edit text. */
export function publishPlan(deck: Deck) {
  const local = { commanders: Object.fromEntries(deck.commanders.map((c) => [c, 1])), ...deck.boards };
  return {
    moxfield_url: deck.moxfieldId ? deckUrl(deck.moxfieldId) : null,
    changes_since_last_pull: deck.remote ? diffBoards(deck.remote, local) : null,
    bulk_edit_text: deck.toText(),
    instructions:
      "Open the deck on Moxfield -> Bulk Edit -> replace everything with bulk_edit_text -> Save. " +
      "Then mark the deck as synced so future diffs are relative to this state.",
  };
}

export function markSynced(deck: Deck): void {
  deck.remote = { commanders: Object.fromEntries(deck.commanders.map((c) => [c, 1])), ...structuredClone(deck.boards) };
  deck.log("sync", [], "all", "marked as matching Moxfield");
}
