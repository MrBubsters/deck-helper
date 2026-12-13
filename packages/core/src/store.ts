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
 *
 * Owners. In the database every deck belongs to an owner: a signed-in account of the hosted web app, or '' (no
 * owner) while the database has no accounts. A PostgresStore is opened for one owner and only ever sees that
 * owner's decks. Once the database has accounts, a front end without a login (the CLI, the MCP server, a local
 * dh-web) must say whose decks it works on with DECKHELPER_OWNER=<email>; it refuses to start otherwise.
 *
 * Which store applies. deckStore() returns, in order: the store of the current request (withStore: the hosted
 * server runs each signed-in request, and the agent tool calls it starts, inside the user's store); else the
 * default store set with setDefaultStore; else the one the config names. A hosted server calls setDefaultStore(null),
 * so deck code that runs outside a signed-in request fails (NoDeckStore) instead of reaching anyone's decks.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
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
  /** Store an image only if none has this name yet, in one step: true if written, false if the name was taken. */
  createCover(name: string, bytes: Uint8Array, type: string): Promise<boolean>;
  deleteCover(name: string): Promise<void>;
  /**
   * Deletes an image unless a deck in the store still shows it; true if deleted. Decks can share an image (copies
   * made before each copy got its own, decks moved in together), so removing one deck's cover mustn't break another's.
   */
  deleteCoverIfUnused(name: string): Promise<boolean>;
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
  async createCover(name: string, bytes: Uint8Array, _type?: string) {
    if (!safeCoverName(name)) throw new Error(`Bad cover name '${name}'`);
    mkdirSync(this.coversDir, { recursive: true });
    // written in full to a temp file, then hard-linked into place: the link fails if the name exists, and nobody sees
    // a half-written image
    const target = join(this.coversDir, name);
    const tmp = join(this.coversDir, `.${name}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(tmp, bytes);
    try {
      linkSync(tmp, target);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EXDEV") throw e;
      if (existsSync(target)) return false; // a file system without hard links: check, then move
      renameSync(tmp, target);
      return true;
    } finally {
      try { unlinkSync(tmp); } catch { /* moved away */ }
    }
  }
  async deleteCover(name: string) {
    if (!safeCoverName(name)) return;
    try { unlinkSync(join(this.coversDir, name)); } catch { /* already gone */ }
  }
  async deleteCoverIfUnused(name: string) {
    for (const d of await this.all()) {
      const cover = (d.data as DeckFile).cover;
      if (cover && "upload" in cover && cover.upload === name) return false;
    }
    await this.deleteCover(name);
    return true;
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

/**
 * Opens the store the config (or `spec`) names. For the database, `owner` (an account's email, default
 * DECKHELPER_OWNER) picks whose decks; without one the decks with no owner are used, which is refused once the
 * database has accounts.
 */
export async function openStore(spec: { databaseUrl?: string; decksDir?: string; owner?: string } = {}): Promise<DeckStore> {
  const url = spec.databaseUrl ?? config.databaseUrl;
  if (!url) return new FileStore(spec.decksDir ?? config.decksDir);
  let mod: { PostgresStore: { open(url: string, opts: { ownerEmail?: string }): Promise<DeckStore> } };
  try {
    mod = await import(POSTGRES_PACKAGE);
  } catch (e) {
    throw new DeckStoreUnavailable(`DECKHELPER_DATABASE_URL is set but ${POSTGRES_PACKAGE} could not be loaded (run \`npm install\`): ${(e as Error).message}`);
  }
  try {
    return await mod.PostgresStore.open(url, { ownerEmail: spec.owner ?? config.owner });
  } catch (e) {
    throw new DeckStoreUnavailable((e as Error).message); // its message names the (redacted) address and the fix
  }
}

/** The configured store can't be opened: the database is unreachable, or it has accounts and no owner was given. */
export class DeckStoreUnavailable extends Error {
  override name = "DeckStoreUnavailable";
}

let current: { key: string; store: Promise<DeckStore> } | null = null;

const requestStore = new AsyncLocalStorage<DeckStore>();
/** undefined: the config's store. null: none (a hosted server). */
let defaultStore: DeckStore | null | undefined;

/** No store applies: a hosted server reached deck code outside a signed-in request. */
export class NoDeckStore extends Error {
  override name = "NoDeckStore";
}

/** Runs fn (and everything it starts, including async work) with this store as the current one. */
export function withStore<T>(store: DeckStore, fn: () => T): T {
  return requestStore.run(store, fn);
}

/**
 * The store used outside withStore: a store, null for none (a hosted server: deck code outside a signed-in request
 * then fails instead of reaching a shared store), or undefined to go back to the config's store.
 */
export function setDefaultStore(store: DeckStore | null | undefined): void {
  defaultStore = store;
}

/**
 * The store every deck operation uses: the current request's (withStore), else the default (setDefaultStore), else
 * the one the config names, chosen on each call (so tests and a long-running server can switch it) and opened once
 * per choice.
 */
export function deckStore(): Promise<DeckStore> {
  const scoped = requestStore.getStore();
  if (scoped) return Promise.resolve(scoped);
  if (defaultStore === null) return Promise.reject(new NoDeckStore("No deck store: deck operations on this server need a signed-in user"));
  if (defaultStore) return Promise.resolve(defaultStore);
  const url = config.databaseUrl;
  const key = url ? `pg:${url}#${config.owner ?? ""}` : `files:${config.decksDir}`;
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
 * Copy every deck and cover from one store into another: deck files into the database, one user's decks out to
 * files, a backup. Slugs, history, blocks and notes come across unchanged. Decks the target already has are skipped
 * unless `overwrite`, so running it twice is safe: without `overwrite` each deck is written create-only, so a deck
 * someone creates in the target meanwhile (another site) is skipped, never replaced. A deck whose uploaded image is
 * missing falls back to the default cover rather than a broken one. Each copied deck gets an image of its own: it
 * never replaces or shares one the target already has under the same name (the copy gets a new name instead), and
 * an image is removed again only by the copy that created it. A deck that can't be copied is listed in `failed` and
 * the rest still go.
 */
export async function copyStore(from: DeckStore, to: DeckStore, opts: { overwrite?: boolean } = {}) {
  const copied: string[] = [], skipped: string[] = [], failed: { slug: string; error: string }[] = [];
  let covers = 0;
  for (const d of await from.all()) {
    let wroteCover: string | null = null; // an image this copy added to the target, removed again if the deck isn't
    try {
      if (!opts.overwrite && (await to.has(d.slug))) {
        skipped.push(d.slug);
        continue;
      }
      let data = d.data as DeckFile;
      const cover = data.cover;
      if (cover && "upload" in cover) {
        const bytes = safeCoverName(cover.upload) ? await from.getCover(cover.upload) : null;
        if (!bytes) {
          const { cover: _missing, ...rest } = data;
          data = rest;
        } else if (!(await replacingOwnImage(to, d.slug, cover.upload, bytes, opts.overwrite))) {
          // The image this copy writes is its own: created only under a name nobody holds (create-only, so a copy
          // running at the same time can't swap the bytes), under a new name if this one is taken. So the clean-up
          // below never deletes an image another deck uses, and no two decks share one by accident.
          let name = cover.upload;
          if (!(await to.createCover(name, bytes, coverType(name)))) {
            name = `${d.slug}-${randomBytes(4).toString("hex")}${extname(cover.upload)}`;
            if (!(await to.createCover(name, bytes, coverType(name)))) throw new Error(`couldn't store the cover image as ${name}`);
          }
          wroteCover = name;
          covers++;
          if (name !== cover.upload) data = { ...data, cover: { upload: name } };
        }
      }
      try {
        await to.put(d.slug, data, { overwrite: !!opts.overwrite });
      } catch (e) {
        if (opts.overwrite || !(e instanceof DeckConflict)) throw e;
        if (wroteCover) await to.deleteCover(wroteCover).catch(() => {});
        skipped.push(d.slug); // created in the target since the check above
        continue;
      }
      copied.push(d.slug);
    } catch (e) {
      if (wroteCover) await to.deleteCover(wroteCover).catch(() => {});
      failed.push({ slug: d.slug, error: (e as Error).message });
    }
  }
  return { from: from.location, to: to.location, copied, skipped, failed, covers };
}

/**
 * With `overwrite`, the target's deck of this slug may already show this very image under this name (a re-import):
 * it keeps that image rather than gaining a second copy.
 */
async function replacingOwnImage(to: DeckStore, slug: string, name: string, bytes: Uint8Array, overwrite?: boolean): Promise<boolean> {
  if (!overwrite) return false;
  const current = (await to.get(slug))?.data.cover;
  if (!(current && typeof current === "object" && "upload" in current && current.upload === name)) return false;
  const there = await to.getCover(name);
  return !!there && Buffer.compare(there, bytes) === 0;
}

const COVER_EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
/** The image type an uploaded cover's name implies (uploads are named by their checked type). */
export const coverType = (name: string): string => COVER_EXT[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
