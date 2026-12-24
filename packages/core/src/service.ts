/**
 * Deck operations: one layer of plain async functions shared by every front end (CLI, MCP server, web API,
 * in-app agent). Each takes simple arguments and returns JSON-serializable data. This is the product's API
 * surface; front ends are thin wrappers.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { extname } from "node:path";
import { coverType, deckStore, safeCoverName } from "./store.ts";
import * as analysis from "./analysis.ts";
import * as manabaseLib from "./manabase.ts";
import * as archidekt from "./archidekt.ts";
import * as brackets from "./brackets.ts";
import { BOARDS, type Board, type Block, type Cover, Deck, type ManabaseSettings, type DeckFile, DeckNotFound, diffBoards, slugify } from "./deck.ts";
import * as edhrec from "./edhrec.ts";
import { HttpError } from "./http.ts";
import * as moxfield from "./moxfield.ts";
import * as recommend from "./recommend.ts";
import { TextPatternError, textMatcher } from "./textMatch.ts";
import * as scryfall from "./scryfall.ts";
import { FORMATS, formatRules, normalizeFormat } from "./formats.ts";
import * as spellbook from "./spellbook.ts";

export class NotFound extends Error {
  override name = "NotFound";
}
export class BadRequest extends Error {
  override name = "BadRequest";
}

async function load(ref: string): Promise<Deck> {
  try {
    return await Deck.load(ref);
  } catch (e) {
    if (e instanceof DeckNotFound) throw new NotFound(e.message);
    throw e;
  }
}

/** Accept ["A", "B"] or "A; B" or a newline-separated list. */
export function names(items: string[] | string | null | undefined): string[] {
  const list = items == null ? [] : typeof items === "string" ? [items] : items;
  return list.flatMap((n) => n.replaceAll("\n", ";").split(";").map((x) => x.trim()).filter(Boolean));
}

function board(b: string): Board {
  if (!(BOARDS as readonly string[]).includes(b)) throw new BadRequest(`board must be one of ${BOARDS.join(", ")}`);
  return b as Board;
}

const inDeck = (d: Deck) => [...d.commanders, ...Object.keys(d.boards.mainboard)];

// ---------------- cards ----------------

export const card = (name: string, fuzzy = false) => scryfall.named(name, fuzzy);

export async function cards(list: string[] | string) {
  const { found, missing } = await scryfall.collection(names(list));
  return { cards: Object.values(found), not_found: missing };
}

export const search = (query: string, limit = 50, order = "edhrec") => scryfall.search(query, limit, order);
/** Resolve dropped Scryfall URLs (image or card page) to cards; the first URL that resolves wins. */
export async function resolveDrop(urls: string[]) {
  for (const u of urls.slice(0, 6)) {
    const c = await scryfall.fromUrl(u).catch(() => null);
    if (c) return c;
  }
  return null;
}
export const autocomplete = (partial: string) => scryfall.autocomplete(partial);

// ---------------- decks ----------------

/**
 * All decks for the deck picker (card data from the cache): art, colors and format size. Commander formats use the
 * commanders' art and color identity; other formats use their most-played nonland card's art and the main deck's colors.
 */
export async function listDecks() {
  // One read of the store: loading each deck again could fail if another site renamed or deleted it meanwhile.
  const decks = (await (await deckStore()).all()).map((stored) => {
    const d = Deck.summary(stored);
    const rules = formatRules(d.format);
    const mainboard = rules.commander ? {} : (stored.data.boards?.mainboard ?? {});
    return { d, rules, mainboard };
  });
  const wanted = new Set(decks.flatMap(({ d, mainboard }) => [...d.commanders, ...Object.keys(mainboard), ...(d.cover && "card" in d.cover ? [d.cover.card] : [])]));
  let found: Record<string, scryfall.CardSummary> = {};
  try {
    if (wanted.size) found = (await scryfall.collection(wanted)).found;
  } catch {
    // offline: the list still works without art or colors
  }
  return decks.map(({ d, rules, mainboard }) => {
    const art = rules.commander
      ? d.commanders.map((c) => found[c]?.images.art_crop).find(Boolean)
      : Object.entries(mainboard)
          .filter(([n]) => found[n] && analysis.primaryType(found[n]) !== "Land")
          .sort((a, b) => b[1] - a[1])
          .map(([n]) => found[n].images.art_crop)
          .find(Boolean);
    const coverCard = d.cover && "card" in d.cover ? found[d.cover.card]?.images.art_crop : null;
    return {
      ...d,
      format_label: rules.label,
      deck_size: rules.size,
      /** Default or chosen-card art; the UI shows `cover` url/upload instead when set. */
      commander_art: coverCard ?? art ?? null,
      color_identity: analysis.deckColors({ format: d.format, commanders: d.commanders, boards: { mainboard } }, found),
    };
  });
}

/** A deck as the API returns it: the deck file without the sync snapshot, plus slug/count and optional card data. */
export type DeckView = Omit<DeckFile, "remote"> & {
  slug: string;
  /** The deck's format rules (formats.ts). */
  format_rules: ReturnType<typeof formatRules>;
  card_count: number;
  cards?: Record<string, scryfall.CardSummary>;
  not_found?: string[];
};

export async function getDeck(ref: string, opts: { with_cards?: boolean; history?: number } = {}): Promise<DeckView> {
  const { with_cards = false, history = 10 } = opts;
  const d = await load(ref);
  const { remote: _remote, ...json } = d.toJSON();
  const out: DeckView = { ...json, slug: d.slug, format_rules: formatRules(d.format), card_count: d.count(), history: history ? d.history.slice(-history) : [] };
  if (with_cards) {
    const { found, missing } = await scryfall.collection(d.allNames());
    out.cards = found; // keyed by the name as it appears in the boards
    out.not_found = missing;
  }
  return out;
}

export async function deckText(ref: string, opts: { include_maybe?: boolean; tags?: boolean } = {}) {
  return (await load(ref)).toText({ includeMaybe: opts.include_maybe ?? true, tags: opts.tags ?? false });
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Pick the slug for a new deck. A deck with the same name already there is a re-import: refuse unless force.
 * A different deck that merely slugifies the same (e.g. "Otters!" vs "otters?") gets "-2", "-3", ... instead.
 * An explicit slug is never changed.
 */
async function claimSlug(d: Deck, opts: { slug?: string | null; force?: boolean }) {
  if (opts.force || !(await d.exists())) return;
  const taken = () => new BadRequest(`Deck '${d.slug}' exists (pass force=true to overwrite)`);
  if (opts.slug) throw taken();
  const base = d.slug;
  for (let i = 2; await d.exists(); i++) {
    if (sameName((await Deck.load(d.slug)).name, d.name)) throw taken();
    d.slug = `${base}-${i}`;
  }
}

/** The next free slug for `d`: its own, else "-2", "-3", ... */
async function freeSlug(d: Deck, base = d.slug) {
  d.slug = base;
  for (let i = 2; await d.exists(); i++) d.slug = `${base}-${i}`;
}

export async function createDeck(name: string, opts: { format?: string; commanders?: string[] | string; notes?: string; from_average?: boolean; slug?: string; force?: boolean } = {}) {
  const format = parseFormat(opts.format ?? "commander");
  const rules = formatRules(format);
  const d = new Deck({ name, commanders: names(opts.commanders), slug: opts.slug, format });
  if (!rules.commander && d.commanders.length) throw new BadRequest(`${rules.label} decks have no commander`);
  if (opts.from_average && format !== "commander") throw new BadRequest("from_average uses EDHREC's Commander data and only works for Commander decks");
  await claimSlug(d, opts);
  if (d.commanders.length) {
    const { found, missing } = await scryfall.collection(d.commanders);
    if (missing.length) throw new BadRequest(`Unknown commander name(s): ${missing.join(", ")}`);
    d.commanders = d.commanders.map((c) => found[c].name);
  }
  if (opts.from_average) {
    if (!d.commanders.length) throw new BadRequest("from_average needs a commander");
    const avg = await edhrec.averageDeck(d.commanders);
    for (const entries of Object.values(avg.cards))
      for (const [cname, qty] of entries) if (!d.commanders.includes(cname)) d.boards.mainboard[cname] = (d.boards.mainboard[cname] ?? 0) + qty;
    d.log("seed", [], "mainboard", "seeded from EDHREC average deck");
  }
  d.notes = opts.notes ?? "";
  d.log("create", [], "all", opts.notes ?? "");
  const path = await d.save({ overwrite: opts.force });
  return { slug: d.slug, path, commanders: d.commanders, cards: d.count() };
}

export async function importText(text: string, name: string, opts: { format?: string; commanders?: string[] | string; slug?: string; source_url?: string | null; force?: boolean } = {}) {
  const d = Deck.fromText(text, name, names(opts.commanders));
  if (opts.format) {
    d.format = parseFormat(opts.format);
    if (!formatRules(d.format).commander) {
      for (const c of d.commanders) d.boards.mainboard[c] = (d.boards.mainboard[c] ?? 0) + 1;
      d.commanders = [];
    }
  }
  if (opts.slug) d.slug = opts.slug;
  await claimSlug(d, opts);
  const url = opts.source_url;
  if (url && url.includes("moxfield.com")) {
    d.moxfieldId = moxfield.publicId(url);
    d.sources.moxfield = moxfield.deckUrl(d.moxfieldId);
    moxfield.markSynced(d);
  } else if (url) d.sources.url = url;
  d.log("import", [], "all", `imported from ${url || "text"}`);
  await d.save({ overwrite: opts.force });
  return { slug: d.slug, commanders: d.commanders, cards: d.count() };
}

/** Import from a deck host by URL. Archidekt works (public JSON); Moxfield needs text or an approved UA. */
export async function importUrl(url: string, opts: { name?: string; slug?: string; force?: boolean } = {}) {
  let d: Deck;
  if (url.includes("archidekt.com")) d = await archidekt.pull(url, { slug: opts.slug, name: opts.name });
  else if (url.includes("moxfield.com")) {
    try {
      d = await moxfield.pull(url, opts.slug);
    } catch (e) {
      if (e instanceof moxfield.MoxfieldUnavailable) throw new BadRequest(`${e.message} Export the deck from Moxfield as text and import that with source_url=${url}.`);
      throw e;
    }
    if (opts.name) d.name = opts.name;
  } else throw new BadRequest("Only archidekt.com and moxfield.com URLs are supported; paste text for other sites.");
  await claimSlug(d, opts);
  await d.save({ overwrite: opts.force });
  return { slug: d.slug, name: d.name, commanders: d.commanders, cards: d.count(), sources: d.sources };
}

/**
 * Copy a deck under a new name (default "<name> (copy)"): boards, commanders, format, notes, blocks, cover and mana
 * base settings. The copy is a new local deck: it is not linked to the original's Moxfield/Archidekt source (so a
 * publish never targets the original's host deck), and its history starts with one "duplicate" entry.
 */
export async function duplicateDeck(ref: string, opts: { name?: string | null; slug?: string | null } = {}) {
  const src = await load(ref);
  const name = opts.name?.trim() || `${src.name} (copy)`;
  const { remote: _r, moxfield_id: _m, sources: _s, history: _h, ...json } = src.toJSON();
  const d = new Deck({ ...json, name, slug: opts.slug ?? undefined });
  if (opts.slug && (await d.exists())) throw new BadRequest(`Deck '${d.slug}' exists`);
  await freeSlug(d); // a copy may share a name with another deck: always take the next free slug
  if (d.cover && "upload" in d.cover) {
    const store = await deckStore();
    const bytes = safeCoverName(d.cover.upload) ? await store.getCover(d.cover.upload) : null;
    if (bytes) {
      const file = `${d.slug}-${randomBytes(4).toString("hex")}${extname(d.cover.upload)}`;
      await store.putCover(file, bytes, coverType(file)); // own image: deleting either deck leaves the other's cover alone
      d.cover = { upload: file };
    } else d.cover = null;
  }
  d.log("duplicate", [], "all", `duplicated from '${src.name}' (${src.slug})`);
  await d.save();
  return { slug: d.slug, name: d.name, from: src.slug, cards: d.count() };
}

export async function deleteDeck(ref: string) {
  const d = await load(ref);
  await (await deckStore()).delete(d.slug);
  await removeUpload(d);
  return { deleted: d.slug };
}

// ---------------- cover art ----------------

const COVER_TYPES: Record<string, { ext: string; magic: (b: Uint8Array) => boolean }> = {
  "image/png": { ext: "png", magic: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  "image/jpeg": { ext: "jpg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/webp": { ext: "webp", magic: (b) => String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP" },
  "image/gif": { ext: "gif", magic: (b) => String.fromCharCode(...b.slice(0, 4)) === "GIF8" },
};
export const COVER_MAX_BYTES = 8 * 1024 * 1024;
/**
 * Delete the deck's uploaded cover image, if it has one and no other deck shows it (decks can share one: copies
 * made before each copy got its own, decks moved in together). Call after the deck no longer pointing at it was saved.
 */
async function removeUpload(d: { cover: Cover | null }) {
  if (d.cover && "upload" in d.cover) await (await deckStore()).deleteCoverIfUnused(d.cover.upload);
}

const coverLinks = new AsyncLocalStorage<{ httpsOnly: boolean }>();
/**
 * Runs fn (a hosted site's request) with cover links limited to https: the site is served over https, so a browser
 * blocks http images on it, and its content security policy allows only https ones.
 */
export const withHttpsCoverLinks = <T>(fn: () => T): T => coverLinks.run({ httpsOnly: true }, fn);

/** Choose the deck's cover: a card's art (`card`, any card in the deck), an image `url`, or null for the default. */
export async function setCover(ref: string, cover: { card?: string | null; url?: string | null } | null) {
  const d = await load(ref);
  let next: Cover | null = null;
  if (cover?.card) {
    const { found, missing } = await scryfall.collection([cover.card]);
    if (missing.length) throw new BadRequest(`Unknown card name: ${cover.card}`);
    const name = found[cover.card].name;
    if (!d.allNames().has(name)) throw new BadRequest(`${name} is not in this deck`);
    next = { card: name };
  } else if (cover?.url) {
    let u: URL;
    try { u = new URL(cover.url); } catch { throw new BadRequest("Cover URL is not a valid URL"); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new BadRequest("Cover URL must be http(s)");
    if (u.protocol === "http:" && coverLinks.getStore()?.httpsOnly)
      throw new BadRequest("Cover URL must be https:// on this site (browsers block http images on an https page)");
    next = { url: u.toString() };
  }
  const old = { cover: d.cover };
  d.cover = next;
  d.log("cover", [], "all", next ? ("card" in next ? `cover: ${next.card}` : "cover: image link") : "cover: default");
  await d.save();
  await removeUpload(old);
  return { cover: d.cover };
}

/** Store an uploaded cover image (PNG, JPEG, WebP or GIF; checked by content, max 8 MB) and make it the cover. */
export async function uploadCover(ref: string, bytes: Uint8Array, contentType: string) {
  const d = await load(ref);
  const mime = contentType.split(";")[0].trim().toLowerCase();
  const type = COVER_TYPES[mime];
  if (!type) throw new BadRequest("Cover must be a PNG, JPEG, WebP or GIF image");
  if (bytes.length > COVER_MAX_BYTES) throw new BadRequest("Cover image is larger than 8 MB");
  if (bytes.length < 12 || !type.magic(bytes)) throw new BadRequest("File contents don't match the image type");
  const store = await deckStore();
  const file = `${d.slug}-${randomBytes(4).toString("hex")}.${type.ext}`; // new name per upload busts browser caches
  await store.putCover(file, bytes, mime);
  const old = { cover: d.cover };
  d.cover = { upload: file };
  d.log("cover", [], "all", "cover: uploaded image");
  try {
    await d.save();
  } catch (e) {
    await store.deleteCover(file); // the deck never pointed at it
    throw e;
  }
  await removeUpload(old);
  return { cover: d.cover };
}

/** The uploaded cover image for serving, or null when the deck has none. */
export async function coverFile(ref: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
  const d = await load(ref);
  if (!d.cover || !("upload" in d.cover)) return null;
  const file = d.cover.upload;
  if (!safeCoverName(file)) return null; // never follow a path out of the covers dir
  const entry = Object.entries(COVER_TYPES).find(([, t]) => file.endsWith(`.${t.ext}`));
  const bytes = entry ? await (await deckStore()).getCover(file) : null;
  return bytes && entry ? { bytes, type: entry[0] } : null;
}

/**
 * Rename a deck. The slug (file name, URL) follows the name: "Arna" moves jane-copy.json to arna.json, or to
 * arna-2.json when another deck has that slug. A slug that already fits the name (arna, arna-2) is kept, so renaming
 * twice doesn't churn it. Returns the new slug and `from`, the old one; callers holding the old slug must switch.
 */
export async function renameDeck(ref: string, name: string) {
  const d = await load(ref);
  if (typeof name !== "string" || !name.trim()) throw new BadRequest("Deck name can't be empty");
  const from = d.slug;
  const oldName = d.name;
  d.name = name.trim();
  const base = slugify(d.name);
  const fits = from === base || (from.startsWith(`${base}-`) && /^\d+$/.test(from.slice(base.length + 1)));
  if (!fits) await freeSlug(d, base);
  d.log("rename", [], "all", d.slug === from ? `renamed from "${oldName}"` : `renamed from "${oldName}" (${from} -> ${d.slug})`);
  await d.save({ from }); // moving slugs removes the old one in the same step
  return { slug: d.slug, name: d.name, from };
}

export async function addCards(ref: string, list: string[] | string, opts: { board?: string; reason?: string } = {}) {
  const d = await load(ref);
  const b = board(opts.board ?? "mainboard");
  const wanted = names(list);
  const { found, missing } = await scryfall.collection(wanted);
  const canonical = wanted.filter((n) => found[n]).map((n) => found[n].name);
  if (canonical.length) {
    d.add(canonical, b, 1, opts.reason ?? "");
    await d.save();
  }
  return { added: canonical, not_found: missing, board: b, count: d.count() };
}

export async function removeCards(ref: string, list: string[] | string, opts: { board?: string; reason?: string } = {}) {
  const d = await load(ref);
  const b = board(opts.board ?? "mainboard");
  const [removed, missing] = d.remove(names(list), b, opts.reason ?? "");
  if (removed.length) await d.save();
  return { removed, not_in_board: missing, board: b, count: d.count() };
}

/** Match key for a card name: case-insensitive, and a double-faced card matches by its front face. */
const nameKey = (n: string) => n.split(" // ")[0].trim().toLowerCase();

/**
 * Compare a deck list (commanders + mainboard) with the cards physically counted, e.g. from photos of the
 * real deck. `physical` maps card name -> copies seen. Reports what the list expects but was not seen
 * (`missing`), what was seen but is not in the list (`extra`, with the other board it sits in, if any),
 * and how many copies agree.
 */
export async function comparePhysical(ref: string, physical: Record<string, number>) {
  const d = await load(ref);
  const expected = new Map<string, { name: string; qty: number }>();
  const expect = (name: string, qty: number) => {
    const e = expected.get(nameKey(name));
    if (e) e.qty += qty;
    else expected.set(nameKey(name), { name, qty });
  };
  for (const c of d.commanders) expect(c, 1);
  for (const [n, q] of Object.entries(d.boards.mainboard)) expect(n, q);

  const seen = new Map<string, { name: string; qty: number }>();
  for (const [n, q] of Object.entries(physical ?? {})) {
    const qty = Math.floor(Number(q));
    if (!n.trim() || !(qty > 0)) continue;
    const e = seen.get(nameKey(n));
    if (e) e.qty += qty;
    else seen.set(nameKey(n), { name: n.trim(), qty });
  }

  const otherBoard = (key: string): Board | null =>
    BOARDS.find((b) => b !== "mainboard" && Object.keys(d.boards[b] ?? {}).some((n) => nameKey(n) === key)) ?? null;
  const missing: { name: string; expected: number; physical: number }[] = [];
  const extra: { name: string; expected: number; physical: number; board: Board | null }[] = [];
  let matched = 0;
  for (const [key, e] of expected) {
    const have = seen.get(key)?.qty ?? 0;
    matched += Math.min(have, e.qty);
    if (have < e.qty) missing.push({ name: e.name, expected: e.qty, physical: have });
  }
  for (const [key, s] of seen) {
    const want = expected.get(key);
    if (s.qty > (want?.qty ?? 0)) extra.push({ name: want?.name ?? s.name, expected: want?.qty ?? 0, physical: s.qty, board: want ? null : otherBoard(key) });
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const total = (m: Map<string, { qty: number }>) => [...m.values()].reduce((n, e) => n + e.qty, 0);
  return {
    slug: d.slug, expected_count: total(expected), physical_count: total(seen), matched,
    in_sync: !missing.length && !extra.length, missing: missing.sort(byName), extra: extra.sort(byName),
  };
}

export async function moveCards(ref: string, list: string[] | string, opts: { src?: string; dst?: string; reason?: string } = {}) {
  const d = await load(ref);
  const src = board(opts.src ?? "maybeboard"), dst = board(opts.dst ?? "mainboard");
  const moved = d.move(names(list), src, dst, opts.reason ?? "");
  if (moved.length) await d.save();
  return { moved, from: src, to: dst, count: d.count() };
}

/** Set an exact count (0 removes). Used by the web editor's +/- buttons. */
export async function setQuantity(ref: string, name: string, qty: number, opts: { board?: string; reason?: string } = {}) {
  const d = await load(ref);
  const b = board(opts.board ?? "mainboard");
  if (!Number.isInteger(qty) || qty < 0) throw new BadRequest("qty must be a whole number >= 0");
  let key = Object.keys(d.boards[b]).find((k) => k.toLowerCase() === name.toLowerCase());
  if (key === undefined) {
    const { found, missing } = await scryfall.collection([name]);
    if (missing.length) return { not_found: missing, count: d.count() };
    key = found[name].name;
  }
  const have = d.boards[b][key] ?? 0;
  if (qty > have) d.add([key], b, qty - have, opts.reason ?? "");
  else if (qty < have) {
    if (qty === 0) delete d.boards[b][key];
    else d.boards[b][key] = qty;
    d.log("remove", Array(have - qty).fill(key), b, opts.reason ?? "");
  }
  if (qty !== have) await d.save();
  return { name: key, board: b, qty, count: d.count() };
}

export async function setCommanders(ref: string, list: string[] | string) {
  const d = await load(ref);
  const rules = formatRules(d.format);
  if (!rules.commander && names(list).length) throw new BadRequest(`${rules.label} decks have no commander (change the format first)`);
  const wanted = names(list);
  const { found, missing } = await scryfall.collection(wanted);
  if (missing.length) throw new BadRequest(`Unknown card name(s): ${missing.join(", ")}`);
  const next = wanted.map((c) => found[c].name);
  if (next.length > 2) throw new BadRequest("A deck has at most two commanders (partners / background).");
  const main = d.boards.mainboard;
  for (const c of d.commanders) if (!next.includes(c)) main[c] = (main[c] ?? 0) + 1; // former commanders return to the 99
  for (const c of next) {
    if (c in main) {
      main[c] -= 1; // new commanders leave the 99 (one copy)
      if (main[c] <= 0) delete main[c];
    }
  }
  d.commanders = next;
  d.log("set-commander", d.commanders, "commanders", "");
  await d.save();
  return { commanders: d.commanders, count: d.count() };
}

/** Change a deck's format. Leaving a commander format moves the commanders into the main deck. */
export async function setFormat(ref: string, format: string) {
  const d = await load(ref);
  const next = parseFormat(format);
  if (!formatRules(next).commander && d.commanders.length) {
    for (const c of d.commanders) d.boards.mainboard[c] = (d.boards.mainboard[c] ?? 0) + 1;
    d.commanders = [];
  }
  const prev = d.format;
  d.format = next;
  d.log("format", [], "all", `${prev} -> ${next}`);
  await d.save();
  return { format: d.format, format_rules: formatRules(d.format), commanders: d.commanders };
}

/** Format ids the store accepts: every known format, plus "custom" (no legality or size checks). */
export const listFormats = () => [...FORMATS.map(({ id, label, commander, size, copies, sideboard }) => ({ id, label, commander, size, copies, sideboard })), { id: "custom", label: "Custom", commander: false, size: { min: 0 }, copies: null, sideboard: null }];

function parseFormat(name: string): string {
  if (name.trim().toLowerCase() === "custom") return "custom";
  const f = normalizeFormat(name);
  if (!f) throw new BadRequest(`Unknown format '${name}'; valid: ${FORMATS.map((x) => x.id).join(", ")}, custom`);
  return f;
}

export async function setNotes(ref: string, text: string, append = false) {
  const d = await load(ref);
  d.notes = (d.notes && append ? d.notes + "\n" : "") + text;
  await d.save();
  return { notes: d.notes };
}

export async function history(ref: string, n = 20) {
  return (await load(ref)).history.slice(-n);
}

/** Mana base color analysis (Monte Carlo): cast rate and delay per spell, sources per color, "+1 land" variants. */
/** A token (or emblem) the deck can make. */
export interface DeckToken {
  name: string;
  type_line: string | null;
  power: string | null;
  toughness: string | null;
  colors: string[];
  oracle_text: string;
  /** Card image and art crop of one printing of the token. */
  image: string | null;
  art: string | null;
  scryfall_id: string | null;
  /** Cards in the deck that make it. */
  from: string[];
}

/**
 * The tokens (and emblems) the deck's cards can make, from Scryfall's related cards: what to bring to the table.
 * The same token from several cards is listed once (printings are merged) with every card that makes it; most-made
 * first. Covers commanders and the mainboard, plus the maybeboard with `maybe`. Tokens Scryfall doesn't link (copies of
 * other cards, tokens made by a card's "create a token that's a copy" text) aren't listed.
 */
export async function deckTokens(ref: string, opts: { maybe?: boolean } = {}) {
  const d = await load(ref);
  const names = [...d.commanders, ...Object.keys(d.boards.mainboard), ...(opts.maybe ? Object.keys(d.boards.maybeboard) : [])];
  const { found } = await scryfall.collection(names);
  const makers = new Map<string, Set<string>>(); // token id -> deck cards
  for (const n of names) for (const t of found[n]?.tokens ?? []) makers.set(t.id.toLowerCase(), (makers.get(t.id.toLowerCase()) ?? new Set()).add(found[n].name));
  const cards = await scryfall.byIds(makers.keys());
  // Different printings of one token have different ids: merge them by oracle id (or by what the token is).
  const merged = new Map<string, DeckToken & { makers: Set<string> }>();
  for (const [id, from] of makers) {
    const c = cards[id];
    if (!c) continue;
    const key = c.oracle_id ?? `${c.name}|${c.type_line}|${c.power}/${c.toughness}|${c.colors.join("")}|${c.oracle_text}`;
    const have = merged.get(key);
    if (have) from.forEach((n) => have.makers.add(n));
    else merged.set(key, {
      name: c.name, type_line: c.type_line, power: c.power, toughness: c.toughness, colors: c.colors, oracle_text: c.oracle_text,
      image: c.images.normal ?? c.images.small, art: c.images.art_crop, scryfall_id: c.scryfall_id, from: [], makers: new Set(from),
    });
  }
  const tokens: DeckToken[] = [...merged.values()]
    .map(({ makers: m, ...t }) => ({ ...t, from: [...m].sort() }))
    .sort((a, b) => b.from.length - a.from.length || a.name.localeCompare(b.name) || (a.type_line ?? "").localeCompare(b.type_line ?? ""));
  return { deck: d.slug, count: tokens.length, tokens };
}

export async function manabase(ref: string, opts: { sims?: number; seed?: number; variants?: boolean } & ManabaseSettings = {}) {
  const d = await load(ref);
  const { found } = await scryfall.collection([...d.commanders, ...Object.keys(d.boards.mainboard)]);
  // Saved settings, overridden by anything passed for this run.
  const saved = d.manabase ?? {};
  const pick = <T,>(v: T | undefined, s: T | undefined) => (v !== undefined && v !== null ? v : s);
  return {
    deck: d.slug,
    ...manabaseLib.analyzeManabase(d, found, {
      sims: opts.sims, seed: opts.seed, variants: opts.variants,
      free_mulligan: pick(opts.free_mulligan, saved.free_mulligan),
      discounts: pick(opts.discounts, saved.discounts), ignore: pick(opts.ignore, saved.ignore),
    }),
  };
}

/**
 * Save mana base analysis settings on the deck (merged with what's there). discounts: generic mana off a card's
 * cost ({"The Great Henge": 4}; 0 removes it); ignore: cards left out; free_mulligan.
 */
export async function setManabaseSettings(ref: string, s: ManabaseSettings & { clear?: boolean }) {
  const d = await load(ref);
  const cur: ManabaseSettings = s.clear ? {} : { ...(d.manabase ?? {}) };
  const deckNames = new Map([...d.allNames()].map((n) => [n.toLowerCase(), n]));
  const known = (n: string) => {
    const name = deckNames.get(n.toLowerCase());
    if (!name) throw new BadRequest(`${n} is not in this deck`);
    return name;
  };
  delete (cur as Record<string, unknown>).on; // retired setting: games always draw on turn 1
  if (s.free_mulligan !== undefined) cur.free_mulligan = s.free_mulligan ?? undefined;
  if (s.discounts) {
    const next = { ...(cur.discounts ?? {}) };
    for (const [n, v] of Object.entries(s.discounts)) {
      const name = known(n);
      const amount = Math.floor(Number(v));
      if (!Number.isFinite(amount) || amount < 0 || amount > 20) throw new BadRequest(`Discount for ${name} must be 0-20`);
      if (amount === 0) delete next[name];
      else next[name] = amount;
    }
    cur.discounts = Object.keys(next).length ? next : undefined;
  }
  if (s.ignore) cur.ignore = s.ignore.length ? [...new Set(s.ignore.map(known))] : undefined;
  for (const k of Object.keys(cur) as (keyof ManabaseSettings)[]) if (cur[k] === undefined) delete cur[k];
  d.manabase = Object.keys(cur).length ? cur : null;
  d.log("manabase", [], "all", `mana analysis settings: ${JSON.stringify(d.manabase ?? {})}`);
  await d.save();
  return { manabase: d.manabase };
}

export async function analyze(ref: string, roleCards = false) {
  const res = await analysis.analyze(await load(ref));
  if (!roleCards) delete res.role_cards;
  return res;
}

export async function diff(ref: string) {
  const d = await load(ref);
  if (!d.remote) return { error: "No remote snapshot. Import with a source URL or mark it synced first." };
  return diffBoards(d.remote, d.boardsWithCommanders());
}

// ---------------- blocks (overlapping card groups that each serve one goal) ----------------

/** Blocks with their live members (cards no longer in the deck are hidden), plus untagged cards. */
export async function getBlocks(ref: string) {
  const d = await load(ref);
  const present = inDeck(d);
  const have = new Set(present);
  const blocks = d.blocks.map((b) => {
    const cs = b.cards.filter((c) => have.has(c));
    return { ...b, cards: cs, count: cs.length };
  });
  const tagged = new Set(blocks.flatMap((b) => b.cards));
  const cardBlocks: Record<string, string[]> = {};
  for (const c of present) {
    const of = d.blocksOf(c);
    if (of.length) cardBlocks[c] = of;
  }
  return { blocks, untagged: present.filter((c) => !tagged.has(c)), card_blocks: cardBlocks };
}

function resolveMembers(d: Deck, list: string[] | string | undefined): [string[], string[]] {
  const lower = new Map(inDeck(d).map((c) => [c.toLowerCase(), c]));
  const ok: string[] = [], missing: string[] = [];
  for (const c of names(list)) {
    const k = lower.get(c.toLowerCase());
    if (k) ok.push(k);
    else missing.push(c);
  }
  return [ok, missing];
}

export interface BlockSpec {
  name: string;
  purpose?: string;
  cards?: string[];
}

/**
 * Write several blocks at once. `suggested` (the default, for agents) marks them as suggestions the user
 * accepts or dismisses; `replace_suggested` first drops earlier suggestions. Accepted blocks are never
 * overwritten here: a matching name is reported in `conflicts` (use editBlock for those).
 */
export async function setBlocks(ref: string, specs: BlockSpec[], opts: { suggested?: boolean; replace_suggested?: boolean } = {}) {
  const { suggested = true, replace_suggested = true } = opts;
  const d = await load(ref);
  if (replace_suggested) d.blocks = d.blocks.filter((b) => !b.suggested);
  const written: string[] = [], conflicts: string[] = [];
  const notInDeck: Record<string, string[]> = {};
  for (const spec of specs) {
    const name = (spec.name ?? "").trim();
    if (!name) continue;
    const existing = d.block(name);
    if (existing && !existing.suggested) {
      conflicts.push(name);
      continue;
    }
    const [members, missing] = resolveMembers(d, spec.cards);
    if (missing.length) notInDeck[name] = missing;
    d.upsertBlock(name, { purpose: spec.purpose ?? "", cards: members, suggested });
    written.push(name);
  }
  d.log("blocks", written, "blocks", `${suggested ? "suggested" : "set"} ${written.length} block(s)`);
  await d.save();
  const out = await getBlocks(d.slug);
  return { written, conflicts, not_in_deck: notInDeck, untagged: out.untagged, block_count: out.blocks.length };
}

/** Change one block: purpose, name, members, or accept a suggestion. Creates the block if it is new. */
export async function editBlock(ref: string, name: string, opts: { purpose?: string | null; rename?: string | null; add?: string[] | null; remove?: string[] | null; accept?: boolean | null } = {}) {
  const d = await load(ref);
  const b: Block = d.block(name) ?? d.upsertBlock(name, { suggested: false });
  if (opts.rename && opts.rename.trim().toLowerCase() !== b.name.toLowerCase()) {
    if (d.block(opts.rename)) throw new BadRequest(`A block named '${opts.rename}' already exists`);
    b.name = opts.rename.trim();
  }
  if (opts.purpose != null) b.purpose = opts.purpose;
  const [added, missing] = resolveMembers(d, opts.add ?? []);
  for (const c of added) if (!b.cards.includes(c)) b.cards.push(c);
  const rm = new Set(names(opts.remove ?? []).map((c) => c.toLowerCase()));
  b.cards = b.cards.filter((c) => !rm.has(c.toLowerCase()));
  if (opts.accept != null) b.suggested = !opts.accept;
  d.log("blocks", [b.name], "blocks", "edited block");
  await d.save();
  return { block: b, not_in_deck: missing };
}

export async function deleteBlock(ref: string, name: string) {
  const d = await load(ref);
  const b = d.block(name);
  if (!b) throw new NotFound(`No block '${name}'`);
  d.blocks = d.blocks.filter((x) => x !== b);
  d.log("blocks", [b.name], "blocks", "deleted block");
  await d.save();
  return { deleted: b.name };
}

/** Accept named suggestions (all of them when `accept` is omitted); optionally drop the rest. */
export async function reviewSuggestions(ref: string, opts: { accept?: string[] | null; dismiss_rest?: boolean } = {}) {
  const d = await load(ref);
  const wanted = opts.accept != null ? new Set(opts.accept.map((n) => n.toLowerCase())) : null;
  const kept: string[] = [], dropped: string[] = [];
  d.blocks = d.blocks.filter((b) => {
    if (!b.suggested) return true;
    if (!wanted || wanted.has(b.name.toLowerCase())) {
      b.suggested = false;
      kept.push(b.name);
      return true;
    }
    if (opts.dismiss_rest) {
      dropped.push(b.name);
      return false;
    }
    return true;
  });
  d.log("blocks", kept, "blocks", `accepted ${kept.length}, dismissed ${dropped.length} suggested block(s)`);
  await d.save();
  return { accepted: kept, dismissed: dropped };
}

/** Compact text of every card in the deck (commanders + mainboard) for reading the whole list at once. */
export async function deckOracle(ref: string, maxText = 350) {
  const d = await load(ref);
  const present = inDeck(d);
  const { found, missing } = await scryfall.collection(present);
  const lines: string[] = [];
  for (const n of present) {
    const c = found[n];
    if (!c) continue;
    let text = (c.oracle_text ?? "").replaceAll("\n", " / ");
    if (text.length > maxText) text = text.slice(0, maxText) + "…";
    const tag = d.commanders.includes(n) ? " [COMMANDER]" : "";
    lines.push(`${d.boards.mainboard[n] ?? 1}x ${n}${tag} | ${c.mana_cost || "-"} | ${c.type_line} | ${text}`);
  }
  return { deck: d.slug, notes: d.notes, cards: lines, not_found: missing };
}

// ---------------- combos (Commander Spellbook) ----------------

/**
 * Combos in the deck (mainboard + commanders), near-misses, and Spellbook's bracket estimate.
 *   bracket_estimate: null outside commander-style formats (brackets are a Commander system); combo power
 *     flags still come from the same Spellbook call
 *   included: every combo whose pieces are all present, with power flags (two-card, lock, extra turns...)
 *   maybeboard_completes: near-misses whose missing pieces are all on the maybeboard (possible accidental combos)
 *   almost: combos one card away, most popular first
 */
export async function combos(ref: string, almostLimit = 40) {
  const d = await load(ref);
  const main = { ...d.boards.mainboard };
  const found = await spellbook.findCombos([...d.commanders], main);
  let est: Omit<spellbook.BracketEstimate, "combo_flags"> & { combo_flags?: Record<string, spellbook.ComboFlags> };
  try {
    est = await spellbook.estimateBracket([...d.commanders], main);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    est = { tag: null, label: null, game_changers: [], mass_land_denial: [], extra_turns: [], banned: [] };
  }
  const flags = est.combo_flags ?? {};
  delete est.combo_flags;
  for (const c of found.included) c.flags = flags[c.id] ?? {};
  const isCommander = formatRules(d.format).commander;
  if (!isCommander) for (const c of [...found.included, ...found.almost]) { c.bracket = null; c.bracket_tag = null; }
  const maybe = new Set(Object.keys(d.boards.maybeboard));
  const almost = [...found.almost].sort((a, b) => b.popularity - a.popularity);
  const completes = almost.filter((c) => c.missing.length && c.missing.every((m) => maybe.has(m)));
  // most dangerous first: two-card combos, then ones that win the game, then fewest pieces
  const included = [...found.included].sort(
    (a, b) => Number(!a.flags?.two_card) - Number(!b.flags?.two_card) || Number(!a.wins) - Number(!b.wins) || a.cards.length - b.cards.length,
  );
  return {
    deck: d.slug,
    identity: found.identity,
    bracket_estimate: isCommander ? est : null,
    included,
    maybeboard_completes: completes,
    almost: almost.filter((c) => !completes.includes(c)).slice(0, almostLimit),
    almost_total: almost.length,
    almost_other_colors: found.almost_other_colors,
    source: { name: "Commander Spellbook", url: spellbook.SITE },
  };
}

/**
 * The Commander bracket the deck's contents put it in (see brackets.ts): Game Changers from Scryfall; two-card
 * combos, extra turns and mass land denial from Commander Spellbook. `bracket` is null outside commander-style
 * formats. If Spellbook can't be reached the answer rests on Game Changers alone and `complete` is false.
 */
export async function bracket(ref: string) {
  const d = await load(ref);
  if (!formatRules(d.format).commander) return { deck: d.slug, bracket: null };
  const names = [...d.commanders, ...Object.keys(d.boards.mainboard)];
  const { found } = await scryfall.collection(names);
  const gameChangers = names.filter((n) => found[n]?.game_changer);
  let checked: Pick<brackets.BracketInput, "two_card_combos" | "extra_turns" | "mass_land_denial"> = { two_card_combos: null, extra_turns: null, mass_land_denial: null };
  try {
    const res = await combos(d.slug, 0);
    const est = res.bracket_estimate;
    if (est?.tag) checked = {
      two_card_combos: res.included.filter((c) => c.flags?.two_card).map((c) => c.cards.map((x) => x.name)),
      extra_turns: est.extra_turns, mass_land_denial: est.mass_land_denial,
    };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
  }
  return { deck: d.slug, bracket: brackets.bracketFor({ game_changers: gameChangers, ...checked }) };
}

// ---------------- recommendations ----------------

export async function recommendCards(opts: {
  deck?: string | null; format?: string | null; commanders?: string[] | null; colors?: string | null; themes?: string[] | null; queries?: string[] | null;
  roles?: string[] | null; types?: string[] | null; text?: string | null; max_usd?: number | null; no_game_changers?: boolean;
  new_only?: boolean; since?: string | null; include_lands?: boolean; budget_page?: string | null; limit?: number; with_text?: boolean;
} = {}) {
  const bad = (opts.roles ?? []).filter((r) => !analysis.ROLES.includes(r));
  if (bad.length) throw new BadRequest(`Unknown role(s) ${bad.join(", ")}; valid: ${analysis.ROLES.join(", ")}`);
  if (opts.text) {
    try { textMatcher(opts.text); } catch (e) { if (e instanceof TextPatternError) throw new BadRequest(e.message); throw e; }
  }
  const res = await recommend.recommend({
    format: opts.format ? parseFormat(opts.format) : null,
    commanders: [...(opts.commanders ?? [])], colors: opts.colors, themes: [...(opts.themes ?? [])], queries: [...(opts.queries ?? [])],
    deck: opts.deck ? await load(opts.deck) : null, limit: opts.limit ?? 60, max_usd: opts.max_usd, no_game_changers: opts.no_game_changers,
    types: [...(opts.types ?? [])], roles: [...(opts.roles ?? [])], text: opts.text, new_only: opts.new_only, since: opts.since,
    include_lands: opts.include_lands ?? true, budget_page: opts.budget_page,
  });
  if (opts.with_text === false) for (const c of res.candidates) delete c.oracle_text;
  return res;
}

export const findCommanders = recommend.findCommanders;

// ---------------- EDHREC passthrough ----------------

export async function edhrecCommander(commanders: string[] | string, opts: { theme?: string | null; budget?: string | null; per_list?: number } = {}) {
  return edhrec.summarizePage(await edhrec.commander(commanders, opts.theme, opts.budget), opts.per_list ?? 15);
}
export async function edhrecTheme(slug: string, opts: { colors?: string | null; per_list?: number } = {}) {
  return edhrec.summarizePage(await edhrec.theme(slug, opts.colors), opts.per_list ?? 20);
}
export const edhrecThemes = (limit = 500) => edhrec.listThemes(limit);
export const edhrecAverage = (commanders: string[] | string, budget?: string | null) => edhrec.averageDeck(commanders, budget);
export const edhrecCombos = (commanders: string[] | string, limit = 20) => edhrec.combos(commanders, limit);

// ---------------- publishing ----------------

/** Text + diff for pasting into Moxfield's Bulk Edit (or any host's text import). */
export const publishPlan = async (ref: string) => moxfield.publishPlan(await load(ref));

export async function markSynced(ref: string) {
  const d = await load(ref);
  moxfield.markSynced(d);
  await d.save();
  return { synced: d.slug };
}

export async function linkSource(ref: string, url: string) {
  const d = await load(ref);
  if (url.includes("moxfield.com")) {
    d.moxfieldId = moxfield.publicId(url);
    d.sources.moxfield = moxfield.deckUrl(d.moxfieldId);
  } else if (url.includes("archidekt.com")) d.sources.archidekt = archidekt.deckUrl(archidekt.deckId(url));
  else d.sources.url = url;
  await d.save();
  return { slug: d.slug, sources: d.sources };
}
