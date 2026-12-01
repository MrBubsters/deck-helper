/**
 * Tiny HTTP layer: built-in fetch, per-host rate limiting, retries, and a SQLite response cache
 * (node:sqlite, no dependencies). The cache file lives in the cache dir and is safe to share between
 * processes (WAL mode + busy timeout).
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body: string;
  constructor(status: number, url: string, body = "") {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 300)}`);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/**
 * Minimum seconds between requests, per host and (optionally) per "host/path" prefix. A request waits for
 * every bucket it falls in. Scryfall allows 10 req/s overall but only 2 req/s on its search, named,
 * random and collection endpoints (https://scryfall.com/docs/api/rate-limits).
 */
const RATE: Record<string, number> = {
  "api.scryfall.com": 0.1,
  "api.scryfall.com/cards/search": 0.5,
  "api.scryfall.com/cards/named": 0.5,
  "api.scryfall.com/cards/random": 0.5,
  "api.scryfall.com/cards/collection": 0.5,
  "api.scryfall.com/cards/manifest": 6.0,
  "json.edhrec.com": 0.25,
  "api2.moxfield.com": 1.0,
  "archidekt.com": 1.0,
  "backend.commanderspellbook.com": 0.5,
};
/** Seconds a host locks us out after a 429 when it sends no Retry-After (Scryfall documents 30 s). */
const COOLDOWN: Record<string, number> = { "api.scryfall.com": 30 };
/** Multiplier for every wait (tests set it to 0). */
export const timing = { scale: 1 };

const nextSlot = new Map<string, number>();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sleep = (ms: number) => wait(ms * timing.scale);

/** Rate buckets a URL belongs to: its host, plus any configured "host/path" prefix it matches. */
export function rateBuckets(url: URL): string[] {
  const keys = [url.host];
  const hp = url.host + url.pathname;
  for (const k of Object.keys(RATE)) if (k.includes("/") && (hp === k || hp.startsWith(`${k}/`))) keys.push(k);
  return keys;
}

/** Reserve the next request slot in every bucket; concurrent callers queue up behind each other. */
async function throttle(keys: string[]): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, ...keys.map((k) => nextSlot.get(k) ?? 0));
  for (const k of keys) nextSlot.set(k, at + (RATE[k] ?? 0.2) * 1000 * timing.scale);
  if (at > now) await wait(at - now);
}

/** After a 429, hold back every request to the host (not just this one) until the lockout is over. */
function coolDown(host: string, seconds: number): void {
  const until = Date.now() + seconds * 1000 * timing.scale;
  nextSlot.set(host, Math.max(nextSlot.get(host) ?? 0, until));
}

/** Retry-After in seconds (delta-seconds or HTTP date), if the response sent one. */
function retryAfter(res: Response): number | undefined {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, n);
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, (t - Date.now()) / 1000);
}

/** JSON with sorted object keys, so equal bodies give equal cache keys. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export class Cache {
  readonly db: DatabaseSync;
  constructor(dir: string = config.cacheDir) {
    mkdirSync(dir, { recursive: true });
    // Separate file from the Python cache (http.sqlite): key formats differ slightly.
    this.db = new DatabaseSync(join(dir, "http-v2.sqlite"), { timeout: 30_000 });
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, fetched REAL, body TEXT)");
  }
  get<T = unknown>(key: string, ttl: number): T | undefined {
    if (ttl <= 0) return undefined;
    const row = this.db.prepare("SELECT fetched, body FROM cache WHERE key = ?").get(key) as
      | { fetched: number; body: string }
      | undefined;
    if (row && Date.now() / 1000 - row.fetched < ttl) return JSON.parse(row.body) as T;
    return undefined;
  }
  put(key: string, value: unknown): void {
    this.db.prepare("INSERT OR REPLACE INTO cache VALUES (?, ?, ?)").run(key, Date.now() / 1000, JSON.stringify(value));
  }
  clear(prefix = ""): number {
    return Number(this.db.prepare("DELETE FROM cache WHERE key LIKE ?").run(`${prefix}%`).changes);
  }
}

let _cache: Cache | undefined;
let _cacheDir: string | undefined;
/** Shared cache for the current cache dir (re-opened if DECKHELPER_CACHE_DIR changes, e.g. in tests). */
export function cache(): Cache {
  const dir = config.cacheDir;
  if (!_cache || _cacheDir !== dir) {
    _cache = new Cache(dir);
    _cacheDir = dir;
  }
  return _cache;
}

export interface RequestOptions {
  params?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Seconds to cache the JSON response (GET always consults the cache; POST only when ttl > 0). */
  ttl?: number;
  retries?: number;
}

export async function requestJson<T = any>(method: "GET" | "POST", url: string, opts: RequestOptions = {}): Promise<T> {
  const { params, body, headers, ttl = 0, retries = 3 } = opts;
  if (params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    url = `${url}?${qs}`;
  }
  const key = `${method} ${url} ${body !== undefined ? stableStringify(body) : ""}`;
  if (method === "GET" || ttl > 0) {
    const hit = cache().get<T>(key, ttl);
    if (hit !== undefined) return hit;
  }
  const hdrs: Record<string, string> = { "User-Agent": config.userAgent, Accept: "application/json", ...headers };
  if (body !== undefined) hdrs["Content-Type"] = "application/json";
  const host = new URL(url).host;
  const buckets = rateBuckets(new URL(url));

  let last: HttpError | undefined;
  for (let attempt = 0; attempt < retries; attempt++) {
    await throttle(buckets);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: hdrs,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      // network error or timeout: retry, then give up with the original error
      if (attempt === retries - 1) throw e;
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (res.ok) {
      const result = (await res.json()) as T;
      if (ttl > 0) cache().put(key, result);
      return result;
    }
    const text = await res.text().catch(() => "");
    if (res.status === 429) {
      // Rate limited: wait out the lockout (Retry-After, or the host's documented cooldown) before any
      // further request to this host. Retrying sooner only extends the lockout.
      last = new HttpError(429, url, text);
      if (attempt < retries - 1) coolDown(host, retryAfter(res) ?? COOLDOWN[host] ?? 1.5 * (attempt + 1));
      continue;
    }
    if (res.status >= 500) {
      last = new HttpError(res.status, url, text);
      if (attempt < retries - 1) await sleep(1500 * (attempt + 1));
      continue;
    }
    throw new HttpError(res.status, url, text);
  }
  throw last ?? new HttpError(429, url, "gave up after retries");
}

export const getJson = <T = any>(url: string, opts: Omit<RequestOptions, "body"> = {}) => requestJson<T>("GET", url, opts);
