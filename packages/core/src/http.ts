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

/** Minimum seconds between requests to each host (be a good citizen). */
const RATE: Record<string, number> = {
  "api.scryfall.com": 0.1,
  "json.edhrec.com": 0.25,
  "api2.moxfield.com": 1.0,
  "archidekt.com": 1.0,
  "backend.commanderspellbook.com": 0.5,
};
const nextSlot = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reserve the next request slot for a host; concurrent callers queue up behind each other. */
async function throttle(host: string): Promise<void> {
  const gap = (RATE[host] ?? 0.2) * 1000;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + gap);
  if (at > now) await sleep(at - now);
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

  for (let attempt = 0; attempt < retries; attempt++) {
    await throttle(host);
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
    if (res.status === 429 || res.status >= 500) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    throw new HttpError(res.status, url, text);
  }
  throw new HttpError(429, url, "gave up after retries");
}

export const getJson = <T = any>(url: string, opts: Omit<RequestOptions, "body"> = {}) => requestJson<T>("GET", url, opts);
