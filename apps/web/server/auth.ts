/**
 * Login for a deck-helper server that is reachable from the internet (see docs/DEPLOYMENT.md).
 *
 * One owner, one password. The server stores only a scrypt hash of it (DECKHELPER_PASSWORD_HASH, made with
 * `dh-web --hash-password`). Logging in creates a random session token, sent as an HttpOnly, Secure,
 * SameSite=Strict `__Host-` cookie. The server keeps only the token's SHA-256 digest: in memory, and in
 * DECKHELPER_SESSIONS_FILE when set, so a restart doesn't log you out. A new password hash ends every session.
 * Failed logins are limited per client (an IPv6 /64 counts as one client) and overall. Password checks run one at
 * a time, so a flood of logins cannot exhaust the server's memory or CPU.
 *
 * Every state-changing request, with or without auth, must come from the app's own origin (isSameOriginRequest).
 * That stops other websites from editing decks through the user's browser.
 */

import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

export const SESSION_COOKIE = "__Host-dh_session";
export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
/** OWASP's recommended minimum for scrypt: N = 2^17, r = 8, p = 1 (about 128 MiB and 0.2-0.5 s per check). */
export const DEFAULT_COST = { log2N: 17, r: 8, p: 1 };
const MAX_SESSIONS = 50;
const MAX_TRACKED_CLIENTS = 10_000;
/** Password checks allowed to wait for the one running; more get a 429 straight away. */
const MAX_QUEUED_CHECKS = 4;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// ---------------- password hashes ----------------

export interface ScryptCost {
  log2N: number;
  r: number;
  p: number;
}

export interface PasswordHash extends ScryptCost {
  salt: Buffer;
  key: Buffer;
}

function deriveKey(password: string, salt: Buffer, cost: ScryptCost): Promise<Buffer> {
  const N = 2 ** cost.log2N;
  const options: ScryptOptions = { N, r: cost.r, p: cost.p, maxmem: 256 * N * cost.r * cost.p };
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFC"), salt, KEY_BYTES, options, (error, key) => (error ? reject(error) : resolve(key))),
  );
}

/**
 * `scrypt:<log2 N>:<r>:<p>:<salt>:<key>` with base64url salt and key. The format has no `$`, `#`, quotes or spaces,
 * so it survives .env files and systemd EnvironmentFile= without escaping.
 */
export async function hashPassword(password: string, cost: ScryptCost = DEFAULT_COST): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(password, salt, cost);
  return ["scrypt", cost.log2N, cost.r, cost.p, salt.toString("base64url"), key.toString("base64url")].join(":");
}

export function parsePasswordHash(text: string): PasswordHash {
  const parts = text.trim().split(":");
  const invalid = new Error("DECKHELPER_PASSWORD_HASH is not a valid hash. Make a new one with `dh-web --hash-password`.");
  if (parts.length !== 6 || parts[0] !== "scrypt") throw invalid;
  const [log2N, r, p] = parts.slice(1, 4).map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  const isBase64Url = (part: string) => /^[A-Za-z0-9_-]+$/.test(part);
  if (!isBase64Url(parts[4]) || !isBase64Url(parts[5])) throw invalid;
  const salt = Buffer.from(parts[4], "base64url");
  const key = Buffer.from(parts[5], "base64url");
  if (!(log2N >= 14 && log2N <= 22 && r >= 1 && r <= 32 && p >= 1 && p <= 16)) throw invalid;
  if (salt.length < SALT_BYTES || key.length !== KEY_BYTES) throw invalid;
  return { log2N, r, p, salt, key };
}

export async function verifyPassword(password: string, hash: PasswordHash): Promise<boolean> {
  const key = await deriveKey(password, hash.salt, hash);
  return timingSafeEqual(key, hash.key);
}

/** Runs tasks one at a time; refuses (returns null) when too many are already waiting. */
class OneAtATime {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private readonly maxQueued: number;
  constructor(maxQueued: number) {
    this.maxQueued = maxQueued;
  }

  run<T>(task: () => Promise<T>): Promise<T> | null {
    if (this.pending > this.maxQueued) return null;
    this.pending++;
    const result = this.tail.then(task);
    this.tail = result.then(
      () => { this.pending--; },
      () => { this.pending--; },
    );
    return result;
  }
}

// ---------------- login limits ----------------

export interface LoginLimits {
  perClient: number;
  perClientWindowMs: number;
  overall: number;
  overallWindowMs: number;
}

/** 5 tries per client per 15 minutes, and 100 failed tries per hour from everyone together. */
export const DEFAULT_LIMITS: LoginLimits = { perClient: 5, perClientWindowMs: 15 * 60_000, overall: 100, overallWindowMs: 60 * 60_000 };

export class LoginLimiter {
  private readonly byClient = new Map<string, number[]>();
  private overall: number[] = [];
  private readonly limits: LoginLimits;
  private readonly now: () => number;

  constructor(limits: LoginLimits = DEFAULT_LIMITS, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  /** Seconds until this client may try again; 0 when it may try now. */
  retryAfter(client: string): number {
    const now = this.now();
    this.overall = this.overall.filter((time) => now - time < this.limits.overallWindowMs);
    const mine = (this.byClient.get(client) ?? []).filter((time) => now - time < this.limits.perClientWindowMs);
    if (mine.length) this.byClient.set(client, mine);
    else this.byClient.delete(client);
    const waits: number[] = [];
    if (mine.length >= this.limits.perClient) waits.push(mine[mine.length - this.limits.perClient] + this.limits.perClientWindowMs - now);
    if (this.overall.length >= this.limits.overall)
      waits.push(this.overall[this.overall.length - this.limits.overall] + this.limits.overallWindowMs - now);
    return waits.length ? Math.max(1, Math.ceil(Math.max(...waits) / 1000)) : 0;
  }

  /** Counts a try before the password is checked, so parallel tries cannot slip past the limit. */
  recordAttempt(client: string): void {
    const now = this.now();
    this.overall.push(now);
    const mine = this.byClient.get(client) ?? [];
    this.byClient.delete(client); // re-insert so the map stays ordered by last attempt
    this.byClient.set(client, [...mine, now]);
    if (this.byClient.size > MAX_TRACKED_CLIENTS) this.byClient.delete(this.byClient.keys().next().value!);
  }

  /** A correct password clears this client's count and takes its try back out of the overall count. */
  recordSuccess(client: string): void {
    this.byClient.delete(client);
    this.overall.pop();
  }
}

/**
 * The key failed logins are counted under. An IPv6 user usually holds a whole /64, so one address per guess
 * would dodge the per-client limit: count the /64. IPv4-mapped IPv6 (::ffff:1.2.3.4) counts as the IPv4 address.
 */
export function limitKey(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1];
  if (!address.includes(":")) return address;
  const bare = address.split("%")[0].toLowerCase(); // drop a zone id (fe80::1%eth0)
  const halves = bare.split("::");
  if (halves.length > 2) return address;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  const prefix = groups.slice(0, 4).map((group) => parseInt(group, 16));
  if (prefix.length < 4 || prefix.some((group) => Number.isNaN(group) || group > 0xffff)) return address;
  return `${prefix.map((group) => group.toString(16)).join(":")}::/64`;
}

// ---------------- sessions ----------------

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export interface SessionStore {
  /** File that keeps sessions across restarts. It holds only token digests, which can't be used as cookies. */
  file: string;
  /** Sessions saved under a different scope are dropped on load: a new password hash logs every browser out. */
  scope: string;
}

export class Sessions {
  /** SHA-256 of the token -> expiry time (ms). Only digests are kept, never the tokens themselves. */
  private readonly expiryByDigest = new Map<string, number>();
  readonly maxAgeMs: number;
  private readonly now: () => number;
  private readonly store: SessionStore | undefined;

  constructor(maxAgeMs: number, now: () => number = Date.now, store?: SessionStore) {
    this.maxAgeMs = maxAgeMs;
    this.now = now;
    this.store = store;
    if (store) this.load(store);
  }

  private load(store: SessionStore): void {
    if (!existsSync(store.file)) return;
    try {
      const saved = JSON.parse(readFileSync(store.file, "utf8")) as { scope?: unknown; sessions?: Record<string, unknown> };
      if (saved.scope !== store.scope || !saved.sessions || typeof saved.sessions !== "object") return;
      const now = this.now();
      for (const [key, expiry] of Object.entries(saved.sessions)) {
        // a shorter DECKHELPER_SESSION_DAYS also shortens sessions made before it
        if (/^[0-9a-f]{64}$/.test(key) && typeof expiry === "number" && expiry > now && expiry <= now + this.maxAgeMs)
          this.expiryByDigest.set(key, expiry);
      }
    } catch (error) {
      console.warn(`deck-helper: ignoring unreadable sessions file ${store.file}: ${(error as Error).message}`);
    }
  }

  private save(): void {
    if (!this.store) return;
    const temporary = `${this.store.file}.${randomBytes(4).toString("hex")}.tmp`;
    const sessions = Object.fromEntries(this.expiryByDigest);
    writeFileSync(temporary, JSON.stringify({ scope: this.store.scope, sessions }), { mode: 0o600 });
    renameSync(temporary, this.store.file);
  }

  create(): string {
    const token = randomBytes(32).toString("base64url");
    this.expiryByDigest.set(digest(token), this.now() + this.maxAgeMs);
    if (this.expiryByDigest.size > MAX_SESSIONS) this.expiryByDigest.delete(this.expiryByDigest.keys().next().value!);
    this.save();
    return token;
  }

  isValid(token: string | undefined): boolean {
    if (!token) return false;
    const key = digest(token);
    const expiry = this.expiryByDigest.get(key);
    if (expiry === undefined) return false;
    if (expiry > this.now()) return true;
    this.expiryByDigest.delete(key);
    return false;
  }

  revoke(token: string | undefined): void {
    if (token && this.expiryByDigest.delete(digest(token))) this.save();
  }
}

// ---------------- request checks ----------------

/**
 * True when a request comes from the app's own pages (or from a non-browser client such as curl, which sends
 * neither header). Browsers send Sec-Fetch-Site and Origin on every POST, PUT, PATCH and DELETE.
 */
export function isSameOriginRequest(c: Context): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined && site !== "same-origin") return false;
  const origin = c.req.header("origin");
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === c.req.header("host");
  } catch {
    return false; // "null" (sandboxed frames, file://) or garbage
  }
}

/** Refuses state-changing requests from other sites. Installed with or without auth. */
export const sameOriginOnly: MiddlewareHandler = async (c, next) => {
  if (!SAFE_METHODS.has(c.req.method) && !isSameOriginRequest(c))
    return c.json({ error: "forbidden", message: "Cross-site request refused" }, 403);
  await next();
};

/**
 * The client's address. Behind a reverse proxy (--trust-proxy) it is the last X-Forwarded-For entry, the one
 * the proxy itself added; earlier entries come from the client and can be forged.
 */
export function clientAddress(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const last = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (last) return last;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown"; // not running under @hono/node-server (tests)
  }
}

/** Where to go after logging in: a path on this site only, never another host ("//evil.example", "/\\evil"). */
export function safeNextPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/login")) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return "/";
  return value;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

// ---------------- pages ----------------

function loginPage(next: string, message = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0f1013">
<title>Log in · Deck Helper</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="stylesheet" href="/login.css">
</head>
<body>
<main>
<h1>Deck Helper</h1>
<form method="post" action="/login">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<input type="text" name="username" value="deck-helper" autocomplete="username" hidden>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" maxlength="${MAX_PASSWORD_LENGTH}" required autofocus>
${message ? `<p class="message" role="alert">${escapeHtml(message)}</p>` : ""}
<button type="submit">Log in</button>
</form>
</main>
</body>
</html>
`;
}

const LOGIN_CSS = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1013; color: #e8e6e3;
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { width: min(340px, calc(100vw - 32px)); padding: 28px; border: 1px solid #2a2c33; border-radius: 12px; background: #16171c; }
h1 { margin: 0 0 20px; font-size: 20px; font-weight: 600; }
form { display: grid; gap: 10px; }
label { font-size: 13px; color: #a9a7a3; }
input { width: 100%; padding: 9px 11px; border: 1px solid #34363e; border-radius: 8px; background: #0f1013; color: inherit; font: inherit; }
input:focus { outline: 2px solid #c9a227; outline-offset: 1px; }
button { margin-top: 6px; padding: 9px; border: 0; border-radius: 8px; background: #c9a227; color: #17140a; font: inherit; font-weight: 600; cursor: pointer; }
.message { margin: 0; color: #ff8a80; font-size: 13px; }
`;

/**
 * A browser that follows a link from another site leaves out the SameSite=Strict cookie. This page reloads the
 * same address as a same-site navigation, which does carry the cookie, so a logged-in user isn't asked to log in.
 */
const SAME_SITE_RELOAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0"><meta name="robots" content="noindex"><title>Deck Helper</title></head><body></body></html>`;

// ---------------- wiring ----------------

export interface AuthOptions {
  passwordHash: PasswordHash;
  /** Take the client address from X-Forwarded-For (only when the server is reachable through the proxy alone). */
  trustProxy?: boolean;
  sessionDays?: number;
  /** Keep sessions (as digests) in this file so a restart doesn't log you out. In memory only when unset. */
  sessionsFile?: string;
  limits?: LoginLimits;
  now?: () => number;
}

/** Paths a logged-out browser may use: the login page, what it needs, and logout (harmless without a session). */
const PUBLIC_PATHS = new Set(["/login", "/login.css", "/favicon.svg", "/logout"]);

/** Adds /login, /logout and a gate in front of every other route. Call before registering the app's routes. */
export function installAuth(app: Hono, options: AuthOptions): void {
  const now = options.now ?? Date.now;
  const scope = createHash("sha256").update(options.passwordHash.salt).update(options.passwordHash.key).digest("hex").slice(0, 32);
  const store = options.sessionsFile ? { file: options.sessionsFile, scope } : undefined;
  const sessions = new Sessions((options.sessionDays ?? 14) * 24 * 3600_000, now, store);
  const limiter = new LoginLimiter(options.limits ?? DEFAULT_LIMITS, now);
  const checks = new OneAtATime(MAX_QUEUED_CHECKS);
  const noStore = { "Cache-Control": "no-store" };

  app.use("*", async (c, next) => {
    if (PUBLIC_PATHS.has(c.req.path) || sessions.isValid(getCookie(c, SESSION_COOKIE))) return next();
    if (c.req.path.startsWith("/api/")) return c.json({ error: "unauthorized", message: "Log in to use deck-helper." }, 401, noStore);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.text("Log in first.", 401, noStore);
    if (c.req.header("sec-fetch-site") === "cross-site") return c.html(SAME_SITE_RELOAD, 200, noStore);
    const url = new URL(c.req.url);
    return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, 302);
  });

  app.get("/login.css", (c) => c.body(LOGIN_CSS, 200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=3600" }));

  app.get("/login", (c) => {
    const next = safeNextPath(c.req.query("next"));
    if (sessions.isValid(getCookie(c, SESSION_COOKIE))) return c.redirect(next, 303);
    return c.html(loginPage(next), 200, noStore);
  });

  app.post(
    "/login",
    bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.text("Request too large.", 413) }),
    async (c) => {
      const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const next = safeNextPath(form.next);
      const address = clientAddress(c, !!options.trustProxy);
      const client = limitKey(address);
      const wait = limiter.retryAfter(client);
      if (wait) {
        const minutes = Math.ceil(wait / 60);
        return c.html(loginPage(next, `Too many tries. Wait ${minutes} minute${minutes === 1 ? "" : "s"} and try again.`), 429, {
          ...noStore, "Retry-After": String(wait),
        });
      }
      limiter.recordAttempt(client);
      const password = typeof form.password === "string" && form.password.length <= MAX_PASSWORD_LENGTH ? form.password : "";
      const check = password ? checks.run(() => verifyPassword(password, options.passwordHash)) : Promise.resolve(false);
      if (!check) return c.html(loginPage(next, "The server is busy. Try again in a moment."), 429, { ...noStore, "Retry-After": "5" });
      if (!(await check)) {
        console.warn(`deck-helper: failed login from ${address}`);
        return c.html(loginPage(next, "Wrong password."), 401, noStore);
      }
      limiter.recordSuccess(client);
      setCookie(c, SESSION_COOKIE, sessions.create(), {
        path: "/", httpOnly: true, secure: true, sameSite: "Strict", maxAge: Math.floor(sessions.maxAgeMs / 1000),
      });
      return c.redirect(next, 303);
    },
  );

  app.post("/logout", (c) => {
    sessions.revoke(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
    return c.redirect("/login", 303);
  });
}
