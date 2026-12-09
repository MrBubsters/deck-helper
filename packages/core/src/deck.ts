/**
 * Local deck model. A deck is stored as <decksDir>/<slug>.json (same format the Python version wrote):
 *
 * {
 *   "schema": 1,
 *   "name": "Krenko Goblins",
 *   "format": "commander",
 *   "commanders": ["Krenko, Mob Boss"],
 *   "moxfield_id": "abc123" | null,
 *   "boards": {"mainboard": {"Sol Ring": 1, ...}, "maybeboard": {...}, "sideboard": {...}},
 *   "remote": {...boards as last synced with a host...} | null,
 *   "notes": "the deck's plan",
 *   "sources": {"moxfield": url, "archidekt": url},
 *   "blocks": [{"name": "Artifact ramp", "purpose": "...", "cards": [...], "suggested": false}],
 *   "printings": {"Sol Ring": "<scryfall id>"},   // only cards whose printing was chosen; the rest use the cheapest
 *   "history": [{"at": iso, "action": "add"|"remove"|..., "cards": [...], "board": ..., "reason": ...}]
 * }
 *
 * `boards.mainboard` does NOT include the commanders. Blocks are overlapping groups of cards that each
 * achieve one goal feeding the strategy (like Moxfield tags); agent proposals carry `suggested: true`.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { config, DECK_SCHEMA } from "./config.ts";

export const BOARDS = ["mainboard", "maybeboard", "sideboard"] as const;
export type Board = (typeof BOARDS)[number];
export type BoardMap = Record<string, Record<string, number>>;

export interface Block {
  name: string;
  purpose: string;
  cards: string[];
  suggested: boolean;
}
export interface HistoryEntry {
  at: string;
  action: string;
  cards: string[];
  board: string;
  reason: string;
}
/**
 * The deck's cover art (thumbnail + header banner). Default (null): the commander's art, or for decks without a
 * commander the most-played nonland card. `card` picks a card's art; `url` links an image; `upload` names a file in
 * <decksDir>/covers/.
 */
export type Cover = { card: string } | { url: string } | { upload: string };

/** Saved mana base analysis settings (see manabase.ts). */
export interface ManabaseSettings {
  free_mulligan?: boolean;
  /** Generic mana off a card's cost, e.g. {"The Great Henge": 4}. */
  discounts?: Record<string, number>;
  /** Cards left out of the analysis. */
  ignore?: string[];
}

export interface DeckJson {
  cover?: Cover | null;
  manabase?: ManabaseSettings | null;
  printings?: Record<string, string> | null;
  schema?: number;
  name: string;
  format?: string;
  commanders?: string[];
  moxfield_id?: string | null;
  boards?: Partial<Record<Board, Record<string, number>>>;
  remote?: BoardMap | null;
  notes?: string;
  sources?: Record<string, string>;
  blocks?: Block[];
  history?: HistoryEntry[];
}

/** A deck file as written by save(): every field present. */
export interface DeckFile {
  schema: number;
  name: string;
  format: string;
  commanders: string[];
  moxfield_id: string | null;
  boards: Record<Board, Record<string, number>>;
  remote: BoardMap | null;
  notes: string;
  sources: Record<string, string>;
  blocks: Block[];
  history: HistoryEntry[];
  /** Written only when set, so older files and readers are unaffected. */
  cover?: Cover;
  manabase?: ManabaseSettings;
  /** Card name -> Scryfall id of the printing chosen for it. Cards not listed use their cheapest printing. */
  printings?: Record<string, string>;
}

export class DeckNotFound extends Error {
  override name = "DeckNotFound";
}

/** Local time, seconds precision, no zone: "2026-11-08T14:03:12" (matches Python's isoformat). */
export function now(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * File-safe ASCII slug. Accents are dropped first ("Kennerüd" -> "kennerud", "Nazgûl" -> "nazgul"). Names with no letters or digits (e.g. only emoji) use the emoji's code points, so "🕊️" and
 * "🦦" get different slugs ("1f54a", "1f9a6") instead of both becoming "deck".
 */
export const slugify = (name: string): string => {
  const s = name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s) return s;
  const pics = [...name].filter((c) => /\p{Extended_Pictographic}/u.test(c)).map((c) => c.codePointAt(0)!.toString(16));
  return pics.join("-") || "deck";
};

/** Code-point order, like Python's sorted() on strings (not locale-aware). */
export const byCodepoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortedEntries = (o: Record<string, number>) => Object.entries(o).sort(([a], [b]) => byCodepoint(a, b));
const sortedObj = (o: Record<string, number>) => Object.fromEntries(sortedEntries(o));

const LINE = /^\s*(?:(?<qty>\d+)\s*x?\s+)?(?<name>.+?)(?:\s+\((?<set>[A-Za-z0-9]{2,6})\)(?:\s+(?<num>[^\s*]+))?)?(?:\s+\*[A-Za-z]+\*)*\s*$/;
const SECTION: Record<string, Board | "commanders"> = {
  commander: "commanders", commanders: "commanders",
  deck: "mainboard", main: "mainboard", mainboard: "mainboard",
  sideboard: "sideboard", side: "sideboard",
  maybeboard: "maybeboard", maybe: "maybeboard", considering: "maybeboard",
  companion: "sideboard",
};
const ARCHIDEKT_SKIP = new Set(["commander", "maybeboard", "sideboard", "considering"]);

/**
 * Pull tags off a decklist line.
 *   Moxfield:  `1 Sol Ring (C21) 263 #Ramp #!Mana Rocks`  (`#!` = global tag; card names never contain " #")
 *   Archidekt: `1x Sol Ring (c21) 263 [Ramp,Artifact{noDeck}]` (optionally followed by ^Color Tag^)
 */
export function splitTags(line: string): [string, string[]] {
  const tags: string[] = [];
  const m = /\s+\[([^\]]*)\](?:\s*\^[^^]*\^)?\s*$/.exec(line);
  if (m) {
    for (const raw of m[1].split(",")) {
      const name = raw.replace(/\{[^}]*\}/g, "").trim();
      if (name && !ARCHIDEKT_SKIP.has(name.toLowerCase())) tags.push(name);
    }
    line = line.slice(0, m.index);
  }
  line = line.replace(/(\s+\*[A-Za-z]+\*)+\s*$/, ""); // foil/etched markers may trail the tags
  const i = line.indexOf(" #");
  if (i >= 0) {
    for (const raw of line.slice(i + 2).split(" #")) {
      const name = raw.replace(/^!+/, "").trim();
      if (name) tags.push(name);
    }
    line = line.slice(0, i);
  }
  return [line.trimEnd(), [...new Set(tags)]];
}

/** Card-level diff per board: {board: {add: {name: n}, remove: {name: n}}}. */
export function diffBoards(old: BoardMap, next: BoardMap): Record<string, { add: Record<string, number>; remove: Record<string, number> }> {
  const out: Record<string, { add: Record<string, number>; remove: Record<string, number> }> = {};
  for (const b of new Set([...Object.keys(old), ...Object.keys(next)])) {
    const o = old[b] ?? {}, n = next[b] ?? {};
    const add: Record<string, number> = {}, remove: Record<string, number> = {};
    for (const [c, q] of Object.entries(n)) if (q > (o[c] ?? 0)) add[c] = q - (o[c] ?? 0);
    for (const [c, q] of Object.entries(o)) if (q > (n[c] ?? 0)) remove[c] = q - (n[c] ?? 0);
    if (Object.keys(add).length || Object.keys(remove).length) out[b] = { add, remove };
  }
  return out;
}

export class Deck {
  name: string;
  slug: string;
  commanders: string[];
  format: string;
  moxfieldId: string | null;
  boards: Record<Board, Record<string, number>>;
  remote: BoardMap | null;
  notes: string;
  sources: Record<string, string>;
  blocks: Block[];
  history: HistoryEntry[];
  cover: Cover | null;
  manabase: ManabaseSettings | null;
  /** Card name -> Scryfall id of the printing chosen for it (default: the cheapest printing). */
  printings: Record<string, string>;

  constructor(init: Partial<DeckJson> & { name: string; slug?: string }) {
    this.name = init.name;
    this.slug = init.slug || slugify(init.name);
    this.commanders = [...(init.commanders ?? [])];
    this.format = init.format ?? "commander";
    this.moxfieldId = init.moxfield_id ?? null;
    this.boards = { mainboard: {}, maybeboard: {}, sideboard: {} };
    for (const b of BOARDS) this.boards[b] = { ...(init.boards?.[b] ?? {}) };
    this.remote = init.remote ?? null;
    this.notes = init.notes ?? "";
    this.sources = { ...(init.sources ?? {}) };
    this.blocks = (init.blocks ?? []).map((b) => ({ ...b, cards: [...b.cards] }));
    this.history = [...(init.history ?? [])];
    this.cover = init.cover ?? null;
    this.manabase = init.manabase ?? null;
    this.printings = { ...(init.printings ?? {}) };
    if (this.moxfieldId && !("moxfield" in this.sources)) this.sources.moxfield = `https://moxfield.com/decks/${this.moxfieldId}`;
  }

  // ---------- persistence ----------
  get path(): string {
    return join(config.decksDir, `${this.slug}.json`);
  }

  toJSON(): DeckFile {
    const names = this.allNames();
    const printings = Object.entries(this.printings).filter(([name]) => names.has(name)).sort(([a], [b]) => byCodepoint(a, b)); // a card that left the deck loses its choice
    return {
      schema: DECK_SCHEMA,
      name: this.name,
      format: this.format,
      commanders: this.commanders,
      moxfield_id: this.moxfieldId,
      boards: { mainboard: sortedObj(this.boards.mainboard), maybeboard: sortedObj(this.boards.maybeboard), sideboard: sortedObj(this.boards.sideboard) },
      remote: this.remote,
      notes: this.notes,
      sources: this.sources,
      blocks: this.blocks,
      history: this.history,
      ...(this.cover ? { cover: this.cover } : {}),
      ...(this.manabase && Object.keys(this.manabase).length ? { manabase: this.manabase } : {}),
      ...(printings.length ? { printings: Object.fromEntries(printings) } : {}),
    };
  }

  /** Atomic replace: a reader (or a concurrent save from the agent/UI) never sees a half-written file. */
  save(): string {
    mkdirSync(config.decksDir, { recursive: true });
    const tmp = join(config.decksDir, `.${this.slug}.json.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(tmp, JSON.stringify(this.toJSON(), null, 2) + "\n");
    renameSync(tmp, this.path);
    return this.path;
  }

  /** Load by slug, by unique partial slug, or by path to a .json file. */
  static load(ref: string): Deck {
    let p = ref;
    if (!extname(ref)) {
      const dir = config.decksDir;
      p = join(dir, `${slugify(ref)}.json`);
      if (!existsSync(p) && existsSync(dir)) {
        const s = slugify(ref);
        const matches = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith(".") && f.includes(s)).sort(byCodepoint);
        if (matches.length === 1) p = join(dir, matches[0]);
        else if (matches.length > 1) throw new DeckNotFound(`'${ref}' is ambiguous: ${matches.map((m) => basename(m, ".json")).join(", ")}`);
      }
    }
    if (!existsSync(p)) throw new DeckNotFound(`No deck '${ref}' in ${config.decksDir}`);
    const d = JSON.parse(readFileSync(p, "utf8")) as DeckJson;
    return new Deck({ ...d, slug: basename(p, ".json") });
  }

  static listAll() {
    const dir = config.decksDir;
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .sort(byCodepoint)
      .map((f) => {
        const d = JSON.parse(readFileSync(join(dir, f), "utf8")) as DeckJson;
        const main = d.boards?.mainboard ?? {};
        return {
          slug: basename(f, ".json"),
          name: d.name,
          commanders: d.commanders ?? [],
          cards: Object.values(main).reduce((a, b) => a + b, 0) + (d.commanders?.length ?? 0),
          format: d.format ?? "commander",
          moxfield_id: d.moxfield_id ?? null,
          sources: d.sources ?? {},
          updated: d.history?.at(-1)?.at ?? null,
          cover: d.cover ?? null,
        };
      });
  }

  // ---------- editing ----------
  count(board: Board = "mainboard"): number {
    const n = Object.values(this.boards[board]).reduce((a, b) => a + b, 0);
    return n + (board === "mainboard" ? this.commanders.length : 0);
  }

  allNames(): Set<string> {
    const s = new Set(this.commanders);
    for (const b of BOARDS) for (const n of Object.keys(this.boards[b])) s.add(n);
    return s;
  }

  add(cards: string[], board: Board = "mainboard", qty = 1, reason = ""): string[] {
    for (const c of cards) this.boards[board][c] = (this.boards[board][c] ?? 0) + qty;
    if (cards.length) this.log("add", [...cards], board, reason);
    return [...cards];
  }

  /** Remove one copy of each card (case-insensitive). Returns [removed canonical names, names not in board]. */
  remove(cards: string[], board: Board = "mainboard", reason = ""): [string[], string[]] {
    const removed: string[] = [], missing: string[] = [];
    const lower = new Map(Object.keys(this.boards[board]).map((k) => [k.toLowerCase(), k]));
    for (const c of cards) {
      const key = lower.get(c.toLowerCase());
      if (key === undefined || !(key in this.boards[board])) {
        missing.push(c);
        continue;
      }
      this.boards[board][key] -= 1;
      if (this.boards[board][key] <= 0) delete this.boards[board][key];
      removed.push(key);
    }
    if (removed.length) this.log("remove", removed, board, reason);
    return [removed, missing];
  }

  move(cards: string[], src: Board, dst: Board, reason = ""): string[] {
    const [moved] = this.remove(cards, src, "");
    if (moved.length && this.history.at(-1)?.action === "remove") this.history.pop();
    for (const c of moved) this.boards[dst][c] = (this.boards[dst][c] ?? 0) + 1;
    if (moved.length) this.log("move", moved, `${src}->${dst}`, reason);
    return moved;
  }

  log(action: string, cards: string[], board: string, reason = ""): void {
    this.history.push({ at: now(), action, cards, board, reason });
  }

  // ---------- blocks ----------
  block(name: string): Block | undefined {
    const key = name.trim().toLowerCase();
    return this.blocks.find((b) => b.name.toLowerCase() === key);
  }

  upsertBlock(name: string, opts: { purpose?: string; cards?: string[]; suggested?: boolean } = {}): Block {
    let b = this.block(name);
    if (!b) {
      b = { name: name.trim(), purpose: "", cards: [], suggested: false };
      this.blocks.push(b);
    }
    if (opts.purpose !== undefined) b.purpose = opts.purpose;
    if (opts.cards !== undefined) b.cards = [...new Set(opts.cards)];
    if (opts.suggested !== undefined) b.suggested = opts.suggested;
    return b;
  }

  tag(card: string, blockNames: string[]): void {
    for (const n of blockNames) {
      const b = this.upsertBlock(n);
      if (!b.cards.includes(card)) b.cards.push(card);
    }
  }

  blocksOf(card: string): string[] {
    return this.blocks.filter((b) => b.cards.includes(card)).map((b) => b.name);
  }

  // ---------- text formats ----------
  /** Moxfield-compatible bulk-edit text. `tags` appends accepted blocks as ` #Tag` suffixes. */
  toText({ includeMaybe = true, tags = false }: { includeMaybe?: boolean; tags?: boolean } = {}): string {
    const t = (n: string) =>
      tags ? this.blocks.filter((b) => b.cards.includes(n) && !b.suggested).map((b) => ` #${b.name}`).join("") : "";
    const lines = this.commanders.length ? ["Commander", ...this.commanders.map((c) => `1 ${c}${t(c)}`), "", "Deck"] : ["Deck"];
    lines.push(...sortedEntries(this.boards.mainboard).map(([n, q]) => `${q} ${n}${t(n)}`));
    if (Object.keys(this.boards.sideboard).length)
      lines.push("", "Sideboard", ...sortedEntries(this.boards.sideboard).map(([n, q]) => `${q} ${n}`));
    if (includeMaybe && Object.keys(this.boards.maybeboard).length)
      lines.push("", "Maybeboard", ...sortedEntries(this.boards.maybeboard).map(([n, q]) => `${q} ${n}`));
    return lines.join("\n") + "\n";
  }

  /** Parse Moxfield / MTGO / Arena / Archidekt text. Section headers and tag suffixes are understood. */
  static fromText(text: string, name: string, commanders: string[] = []): Deck {
    const deck = new Deck({ name });
    let section: Board | "commanders" = "mainboard";
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.trim();
      if (!line || line.startsWith("//") || line.startsWith("#")) continue;
      const header = line.replace(/:+$/, "").trim().toLowerCase();
      if (header in SECTION) {
        section = SECTION[header];
        continue;
      }
      let tags: string[];
      [line, tags] = splitTags(line);
      const m = LINE.exec(line);
      if (!m?.groups) continue;
      const qty = Number(m.groups.qty ?? 1);
      const card = m.groups.name.trim();
      if (tags.length && (section === "commanders" || section === "mainboard")) deck.tag(card, tags);
      if (section === "commanders") deck.commanders.push(card);
      else deck.boards[section][card] = (deck.boards[section][card] ?? 0) + qty;
    }
    for (const c of commanders) {
      delete deck.boards.mainboard[c];
      if (!deck.commanders.includes(c)) deck.commanders.push(c);
    }
    return deck;
  }

  boardsWithCommanders(): BoardMap {
    return { ...Object.fromEntries(BOARDS.map((b) => [b, { ...this.boards[b] }])), commanders: Object.fromEntries(this.commanders.map((c) => [c, 1])) };
  }
}
