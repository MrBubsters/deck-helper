/**
 * Where decks (and uploaded cover images) are kept. Two backends share one interface:
 *
 *   files     <decksDir>/<slug>.json and <decksDir>/covers/<file>. The default; one machine.
 *   postgres  set DECKHELPER_DATABASE_URL=postgres://user:pass@host:5432/db. A database on its own server that
 *             several sites (e.g. prod and dev) read and write at once. Lives in @deck-helper/store-postgres so core
 *             keeps no runtime dependencies; it is loaded only when the URL is set.
 *
 * Every deck carries a version. A save names the version it was loaded at, and the store refuses it (DeckConflict)
 * when someone else saved the deck in between, so two writers (sites, the CLI, the agent, the web UI) never silently
 * overwrite each other's edits. A new deck is saved create-only, so two sites creating the same slug can't clobber
 * each other either. The file store's version is a hash of the file's contents.
 */

import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { config } from "./config.ts";
import type { DeckFile, DeckJson } from "./deck.ts";

export interface StoredDeck {
  slug: string;
  data: DeckJson;
  /** Opaque; pass back to put() as `expected`. null when the store doesn't version decks. */
  version: string | null;
}

/** The deck changed (or was deleted or renamed) since it was loaded; reload it and redo the edit. */
export class DeckConflict extends Error {
  override name = "DeckConflict";
}

export interface PutOptions {
  /** The version the deck was loaded at; null/absent for a new deck (create-only). */
  expected?: string | null;
  /** Rename: the slug the deck is moving from. */
  from?: string;
  /** Write whatever is stored (no version check, replaces an existing deck). */
  overwrite?: boolean;
}

/** The file store's version of a deck file: a hash of its text. */
const contentVersion = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export interface DeckStore {
  readonly kind: "files" | "postgres";
  /** Where the decks are, for `dh paths` and messages. Never includes a password. */
  readonly location: string;
  get(slug: string): Promise<StoredDeck | null>;
  has(slug: string): Promise<boolean>;
  /** Every slug, in code-point order. */
  slugs(): Promise<string[]>;
  /** Every deck, in slug code-point order. */
  all(): Promise<StoredDeck[]>;
  /**
   * Write a deck and return its new version. `expected` is the version it was loaded at: if the stored deck has
   * moved on (or is gone) the write is refused with DeckConflict. No `expected` creates: refused if the slug is
   * taken. `overwrite` writes unconditionally (forced re-imports, Moxfield pulls, store copies). `from` renames: the
   * deck at `from` is removed in the same step; the new slug must be free unless `overwrite`.
   */
  put(slug: string, data: DeckFile, opts?: PutOptions): Promise<string | null>;
  /** Remove a deck; false if there was none. */
  delete(slug: string): Promise<boolean>;
  getCover(name: string): Promise<Uint8Array<ArrayBuffer> | null>;
  putCover(name: string, bytes: Uint8Array, type: string): Promise<void>;
  deleteCover(name: string): Promise<void>;
  /** Every cover image name. */
  covers(): Promise<string[]>;
  /** Release connections (lets a CLI process exit). */
  close(): Promise<void>;
}

const byCodepoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Cover names are generated (`<slug>-<hex>.<ext>`); anything else could name a path outside the covers dir. */
export const safeCoverName = (name: string) => /^[\w.-]+$/.test(name) && !name.startsWith(".");

/** One JSON file per deck, written atomically. */
export class FileStore implements DeckStore {
  readonly kind = "files";
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  get location() { return this.dir; }
  private file(slug: string) { return join(this.dir, `${slug}.json`); }
  private get coversDir() { return join(this.dir, "covers"); }

  async get(slug: string): Promise<StoredDeck | null> {
    const p = this.file(slug);
    if (!existsSync(p)) return null;
    const text = readFileSync(p, "utf8");
    return { slug, data: JSON.parse(text) as DeckJson, version: contentVersion(text) };
  }
  private currentVersion(slug: string): string | null {
    try {
      return contentVersion(readFileSync(this.file(slug), "utf8"));
    } catch {
      return null;
    }
  }
  async has(slug: string) { return existsSync(this.file(slug)); }
  async slugs() {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).map((f) => basename(f, ".json")).sort(byCodepoint);
  }
  async all() {
    const out: StoredDeck[] = [];
    for (const slug of await this.slugs()) {
      const d = await this.get(slug);
      if (d) out.push(d);
    }
    return out;
  }
  /**
   * Atomic replace: a reader never sees a half-written file. The version check and the write run with no await in
   * between, so saves within one process (the web server's concurrent requests, the agent) can't interleave; across
   * processes the window is a few microseconds.
   */
  async put(slug: string, data: DeckFile, opts: PutOptions = {}) {
    const from = opts.from && opts.from !== slug ? opts.from : null;
    const expected = opts.expected ?? null;
    if (!opts.overwrite && expected !== null && this.currentVersion(from ?? slug) !== expected) {
      throw new DeckConflict(`Deck '${from ?? slug}' changed elsewhere since it was loaded (another site, the CLI or the agent); reload it and try again`);
    }
    mkdirSync(this.dir, { recursive: true });
    const text = JSON.stringify(data, null, 2) + "\n";
    const tmp = join(this.dir, `.${slug}.json.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(tmp, text);
    try {
      if (opts.overwrite || (expected !== null && !from)) renameSync(tmp, this.file(slug));
      else this.createFrom(tmp, slug); // new deck or rename: the slug must be free
    } finally {
      try { unlinkSync(tmp); } catch { /* renamed away */ }
    }
    if (from) {
      try { unlinkSync(this.file(from)); } catch { /* already gone */ } // the new file is written first: nothing is lost if this fails
    }
    return contentVersion(text);
  }
  /** Put `tmp` at `slug` only if no deck is there: a hard link fails atomically when the target exists. */
  private createFrom(tmp: string, slug: string) {
    const target = this.file(slug);
    try {
      linkSync(tmp, target);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw new DeckConflict(`Deck '${slug}' already exists (it was just created elsewhere); pick another name or reload`);
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EXDEV") throw e;
      // a file system without hard links: check, then replace
      if (existsSync(target)) throw new DeckConflict(`Deck '${slug}' already exists (it was just created elsewhere); pick another name or reload`);
      renameSync(tmp, target);
    }
  }
  async delete(slug: string) {
    try {
      unlinkSync(this.file(slug));
      return true;
    } catch {
      return false;
    }
  }
  async getCover(name: string) {
    const p = join(this.coversDir, name);
    if (!safeCoverName(name) || !existsSync(p)) return null;
    return new Uint8Array(readFileSync(p));
  }
  /** The type is implied by the name's extension here, so it isn't stored. */
  async putCover(name: string, bytes: Uint8Array, _type?: string) {
    if (!safeCoverName(name)) throw new Error(`Bad cover name '${name}'`);
    mkdirSync(this.coversDir, { recursive: true });
    writeFileSync(join(this.coversDir, name), bytes);
  }
  async deleteCover(name: string) {
    if (!safeCoverName(name)) return;
    try { unlinkSync(join(this.coversDir, name)); } catch { /* already gone */ }
  }
  async covers() {
    if (!existsSync(this.coversDir)) return [];
    return readdirSync(this.coversDir).filter(safeCoverName).sort(byCodepoint);
  }
  async close() {}
}

// The Postgres backend is a separate package with the `postgres` driver; a variable specifier keeps tsc from
// type-checking core against it and keeps `import` lazy, so the CLI runs without it when no URL is set.
const POSTGRES_PACKAGE = "@deck-helper/store-postgres";

export async function openStore(spec: { databaseUrl?: string; decksDir?: string } = {}): Promise<DeckStore> {
  const url = spec.databaseUrl ?? config.databaseUrl;
  if (!url) return new FileStore(spec.decksDir ?? config.decksDir);
  let mod: { PostgresStore: { open(url: string): Promise<DeckStore> } };
  try {
    mod = await import(POSTGRES_PACKAGE);
  } catch (e) {
    throw new Error(`DECKHELPER_DATABASE_URL is set but ${POSTGRES_PACKAGE} could not be loaded (run \`npm install\`): ${(e as Error).message}`);
  }
  return mod.PostgresStore.open(url);
}

let current: { key: string; store: Promise<DeckStore> } | null = null;

/**
 * The store every deck operation uses, chosen from the config on each call (so tests and a long-running server can
 * switch it) and opened once per choice.
 */
export function deckStore(): Promise<DeckStore> {
  const url = config.databaseUrl;
  const key = url ? `pg:${url}` : `files:${config.decksDir}`;
  if (current?.key !== key) {
    const previous = current?.store;
    const store = openStore();
    current = { key, store };
    store.catch(() => { if (current?.store === store) current = null; }); // a failed connect is retried on the next call
    previous?.then((s) => s.close()).catch(() => {});
  }
  return current.store;
}

/** Close the shared store's connections (the CLI calls this before exiting). */
export async function closeDeckStore(): Promise<void> {
  const c = current;
  current = null;
  if (c) await (await c.store.catch(() => null))?.close();
}

/**
 * Copy every deck and cover from one store into another (e.g. the deck files into a new database). Decks the
 * target already has are skipped unless `overwrite`. Covers are copied with their decks' names unchanged.
 */
export async function copyStore(from: DeckStore, to: DeckStore, opts: { overwrite?: boolean } = {}) {
  const copied: string[] = [], skipped: string[] = [];
  let covers = 0;
  for (const d of await from.all()) {
    if (!opts.overwrite && (await to.has(d.slug))) {
      skipped.push(d.slug);
      continue;
    }
    await to.put(d.slug, d.data as DeckFile, { overwrite: true });
    copied.push(d.slug);
    const cover = d.data.cover;
    if (cover && "upload" in cover && safeCoverName(cover.upload)) {
      const bytes = await from.getCover(cover.upload);
      if (bytes) {
        await to.putCover(cover.upload, bytes, coverType(cover.upload));
        covers++;
      }
    }
  }
  return { from: from.location, to: to.location, copied, skipped, covers };
}

const COVER_EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
/** The image type an uploaded cover's name implies (uploads are named by their checked type). */
export const coverType = (name: string): string => COVER_EXT[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
