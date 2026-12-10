/**
 * Where decks live. Every read and write of a deck or an uploaded cover goes through a DeckStore:
 *
 *   FileDeckStore  <decksDir>/<slug>.json and <decksDir>/covers/ (the CLI, the MCP server, local dh-web)
 *   (database)     one signed-in user's decks on a hosted server (see apps/web)
 *
 * Code finds the store with currentStore(). A request runs inside withStore(store, fn), so everything it calls,
 * including agent tool calls, uses that store. Outside any withStore the default store is used. A hosted server
 * sets the default to null with setDefaultStore(null). From then on, code that forgets withStore gets an error
 * instead of somebody's decks (fail closed).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { config } from "./config.ts";
import { Deck, DeckNotFound, byCodepoint, slugify, type Cover, type DeckJson } from "./deck.ts";

/** One row of the deck list: enough to show a deck without loading all of it. */
export interface DeckListing {
  slug: string;
  name: string;
  commanders: string[];
  cards: number;
  format: string;
  moxfield_id: string | null;
  sources: Record<string, string>;
  updated: string | null;
  cover: Cover | null;
}

export interface DeckStore {
  /** Every deck, sorted by slug. */
  list(): DeckListing[];
  /** A deck by slug or by a unique part of one. Throws DeckNotFound. */
  load(ref: string): Deck;
  exists(slug: string): boolean;
  /** Write the deck under deck.slug; returns where it went (a file path, or a description). */
  save(deck: Deck): string;
  delete(slug: string): void;
  /** Uploaded cover images, by file name ([\w.-]+, checked by the caller). */
  readCover(file: string): Uint8Array<ArrayBuffer> | null;
  writeCover(file: string, bytes: Uint8Array): void;
  deleteCover(file: string): void;
  /** Copy a cover to a new name; false when the source is missing. */
  copyCover(from: string, to: string): boolean;
}

/** Builds a deck list row from a deck's JSON. Shared by every store so the list looks the same everywhere. */
export function listingOf(slug: string, d: DeckJson): DeckListing {
  const main = d.boards?.mainboard ?? {};
  return {
    slug,
    name: d.name,
    commanders: d.commanders ?? [],
    cards: Object.values(main).reduce((a, b) => a + b, 0) + (d.commanders?.length ?? 0),
    format: d.format ?? "commander",
    moxfield_id: d.moxfield_id ?? null,
    sources: d.sources ?? {},
    updated: d.history?.at(-1)?.at ?? null,
    cover: d.cover ?? null,
  };
}

/** Decks as JSON files in a folder (DECKHELPER_DECKS_DIR, read on every call so tests can change it). */
export class FileDeckStore implements DeckStore {
  private readonly fixedDir: string | undefined;
  private readonly filePaths: boolean;

  /**
   * `filePaths: false` turns off loading a deck by a path to any .json file (`dh deck show ./x.json`). The web
   * server sets it, so a URL like /api/decks/%2Fsome%2Ffile.json can't read files outside the deck folder.
   */
  constructor(dir?: string, options: { filePaths?: boolean } = {}) {
    this.fixedDir = dir;
    this.filePaths = options.filePaths ?? true;
  }

  get dir(): string {
    return this.fixedDir ?? config.decksDir;
  }

  private get coversDir(): string {
    return join(this.dir, "covers");
  }

  pathOf(slug: string): string {
    return join(this.dir, `${slug}.json`);
  }

  list(): DeckListing[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .sort(byCodepoint)
      .map((f) => listingOf(basename(f, ".json"), JSON.parse(readFileSync(join(this.dir, f), "utf8")) as DeckJson));
  }

  /** By slug, by unique partial slug, or (unless filePaths is off) by path to a .json file. */
  load(ref: string): Deck {
    let path = ref;
    if (!extname(ref) || !this.filePaths) {
      const wanted = slugify(ref);
      path = this.pathOf(wanted);
      if (!existsSync(path) && existsSync(this.dir)) {
        const matches = readdirSync(this.dir).filter((f) => f.endsWith(".json") && !f.startsWith(".") && f.includes(wanted)).sort(byCodepoint);
        if (matches.length === 1) path = join(this.dir, matches[0]);
        else if (matches.length > 1) throw new DeckNotFound(`'${ref}' is ambiguous: ${matches.map((m) => basename(m, ".json")).join(", ")}`);
      }
    }
    if (!existsSync(path)) throw new DeckNotFound(`No deck '${ref}' in ${this.dir}`);
    const json = JSON.parse(readFileSync(path, "utf8")) as DeckJson;
    return new Deck({ ...json, slug: basename(path, ".json") });
  }

  exists(slug: string): boolean {
    return existsSync(this.pathOf(slug));
  }

  /** Atomic replace: a reader (or a concurrent save from the agent/UI) never sees a half-written file. */
  save(deck: Deck): string {
    mkdirSync(this.dir, { recursive: true });
    const tmp = join(this.dir, `.${deck.slug}.json.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(tmp, JSON.stringify(deck.toJSON(), null, 2) + "\n");
    const path = this.pathOf(deck.slug);
    renameSync(tmp, path);
    return path;
  }

  delete(slug: string): void {
    unlinkSync(this.pathOf(slug));
  }

  readCover(file: string): Uint8Array<ArrayBuffer> | null {
    const path = join(this.coversDir, file);
    return existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
  }

  writeCover(file: string, bytes: Uint8Array): void {
    mkdirSync(this.coversDir, { recursive: true });
    writeFileSync(join(this.coversDir, file), bytes);
  }

  deleteCover(file: string): void {
    try {
      unlinkSync(join(this.coversDir, file));
    } catch {
      /* already gone */
    }
  }

  copyCover(from: string, to: string): boolean {
    const source = join(this.coversDir, from);
    if (!existsSync(source)) return false;
    copyFileSync(source, join(this.coversDir, to));
    return true;
  }
}

// ---------------- moving decks between stores ----------------

export interface TransferResult {
  copied: string[];
  /** Already in the target store (kept as they were, unless overwrite). */
  skipped: string[];
  /** Couldn't be read or written; the reason is given. */
  failed: { slug: string; error: string }[];
}

/**
 * Copies every deck, with its uploaded cover, from one store to another: files into the database for a user, or a
 * user's decks out to files. Slugs, history, blocks and notes come across unchanged. A deck the target already has
 * is skipped unless overwrite is set, so running it twice is safe.
 */
export function transferDecks(from: DeckStore, to: DeckStore, options: { overwrite?: boolean } = {}): TransferResult {
  const result: TransferResult = { copied: [], skipped: [], failed: [] };
  for (const { slug } of from.list()) {
    try {
      if (to.exists(slug) && !options.overwrite) {
        result.skipped.push(slug);
        continue;
      }
      const deck = from.load(slug);
      if (deck.slug !== slug) throw new Error(`loading '${slug}' found '${deck.slug}' instead`);
      if (deck.cover && "upload" in deck.cover) {
        const bytes = /^[\w.-]+$/.test(deck.cover.upload) ? from.readCover(deck.cover.upload) : null;
        if (bytes) to.writeCover(deck.cover.upload, bytes);
        else deck.cover = null; // the image is missing: fall back to the default cover rather than a broken one
      }
      to.save(deck);
      result.copied.push(slug);
    } catch (error) {
      result.failed.push({ slug, error: (error as Error).message });
    }
  }
  return result;
}

// ---------------- the current store ----------------

const requestStore = new AsyncLocalStorage<DeckStore>();
let defaultStore: DeckStore | null = new FileDeckStore();

/** Thrown when no store applies: a hosted server reached deck code outside a signed-in request. */
export class NoDeckStore extends Error {
  override name = "NoDeckStore";
}

export function currentStore(): DeckStore {
  const store = requestStore.getStore() ?? defaultStore;
  if (!store) throw new NoDeckStore("No deck store: deck operations on this server need a signed-in user");
  return store;
}

/** Runs fn (and everything it starts, including async work) with this store as the current one. */
export function withStore<T>(store: DeckStore, fn: () => T): T {
  return requestStore.run(store, fn);
}

/** The store used outside withStore. A hosted server passes null so that nothing falls back to a shared store. */
export function setDefaultStore(store: DeckStore | null): void {
  defaultStore = store;
}
