/**
 * Login for a deck-helper server that is reachable from the internet (see docs/DEPLOYMENT.md).
 *
 * Invite-only email codes (accounts.ts): someone types their email, gets an 8-digit code if the email is
 * allowlisted, and types it in. Every page and limit behaves the same either way, so nothing says who has access.
 * The session is better-auth's signed `__Host-` cookie (HttpOnly, Secure, SameSite=Strict), checked against the
 * database on every request.
 *
 * Every request after the gate runs inside the signed-in user's deck store (withStore), so deck code can only see
 * that user's decks. Requests for a code and code checks are limited per client (an IPv6 /64 counts as one client),
 * per email address (codes asked for, and wrong codes, per 15 minutes and per day), and wrong codes overall. The
 * counts live in the database (limits.ts), so every site sharing it (prod and dev) counts together.
 *
 * The wrong-code pauses (per email, and everyone together) hold back only the clients that sent wrong codes. A
 * client with no recent wrong code still logs in, so a stranger who knows a member's email can't lock the member out
 * by sending wrong codes for it. Guessing stays bounded: each email gets at most 10 codes a day with 3 tries each,
 * and an email's own pause kicks in after 10 wrong codes, so a guesser needs a fresh client for each further try.
 * With 100 million possible codes, guessing a member's code is hopeless.
 *
 * Every state-changing request, with or without auth, must come from the app's own origin (isSameOriginRequest).
 * That stops other websites from editing decks through the user's browser.
 */

import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { service, withStore, type DeckStore } from "@deck-helper/core";
import { CODE_LENGTH, CODE_TTL_SECONDS, type AccountUser, type Accounts } from "./accounts.ts";
import type { LimitCounters, LimitStore } from "./limits.ts";

const MAX_EMAIL_LENGTH = 254;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// ---------------- login limits ----------------

/** At most `perClient` tries per key (a client, an email, ...) in any `perClientWindowMs`. */
export interface LoginLimits {
  perClient: number;
  perClientWindowMs: number;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Per client (an IPv6 /64 is one client): 10 requests, asking for a code or checking one, per 15 minutes. */
export const DEFAULT_LIMITS: LoginLimits = { perClient: 10, perClientWindowMs: 15 * MINUTE };
/** Per email, whether or not it is allowlisted (so the limits say nothing about who has access): */
export const EMAIL_LIMITS = {
  /** codes asked for: 3 per 15 minutes... */
  codes: { perClient: 3, perClientWindowMs: 15 * MINUTE },
  /** ...and 10 per day, so nobody can flood a member's inbox or use up the email quota through one address */
  codesPerDay: { perClient: 10, perClientWindowMs: DAY },
  /**
   * wrong codes: 10 per day (logged loudly), then that email is paused until the oldest leaves the window, for
   * every client that sent a wrong code for it that day. Other clients, such as the member at home, aren't paused.
   */
  wrongCodesPerDay: { perClient: 10, perClientWindowMs: DAY },
};
/**
 * Wrong codes from everyone together, per hour. Past it, code checks pause for every client that sent a wrong code
 * in the last hour; clients without one aren't held back, so a flood of wrong codes can't lock members out. Only
 * failures count, and successful logins never use it up. The default suits an alpha with a few members; raise it
 * with DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR (main.ts) as the member count grows.
 */
export const DEFAULT_WRONG_CODES_PER_HOUR = 50;
const HOUR = 60 * MINUTE;
const overallWrongCodes = (perHour: number): LoginLimits => ({ perClient: perHour, perClientWindowMs: HOUR });
/** One wrong code in the window marks a client (or a client and email) as one a pause applies to. */
const failedWithin = (windowMs: number): LoginLimits => ({ perClient: 1, perClientWindowMs: windowMs });
/** The longest window any limit looks back over: older counts are deleted. */
const LONGEST_WINDOW = DAY;

/**
 * One limit, counted in a LimitStore (limits.ts) under its bucket name, so every site sharing the store counts
 * together. Call its methods inside one `exclusive` section to check and record a try as a single step.
 */
export class LoginLimiter {
  private readonly bucket: string;
  private readonly limits: LoginLimits;
  private readonly now: () => number;

  constructor(bucket: string, limits: LoginLimits = DEFAULT_LIMITS, now: () => number = Date.now) {
    this.bucket = bucket;
    this.limits = limits;
    this.now = now;
  }

  /** Seconds until this key may try again; 0 when it may try now. */
  async retryAfter(counters: LimitCounters, key: string): Promise<number> {
    const now = this.now();
    const recent = await counters.times(this.bucket, key, now - this.limits.perClientWindowMs + 1);
    if (recent.length < this.limits.perClient) return 0;
    const wait = recent[recent.length - this.limits.perClient] + this.limits.perClientWindowMs - now;
    return Math.max(1, Math.ceil(wait / 1000));
  }

  /** Counts a try (before it is checked, so parallel tries cannot slip past the limit). */
  recordAttempt(counters: LimitCounters, key: string): Promise<void> {
    return counters.add(this.bucket, key, this.now());
  }

  /** Takes back this key's most recent try, e.g. a reserved try that turned out fine. */
  release(counters: LimitCounters, key: string): Promise<void> {
    return counters.removeNewest(this.bucket, key);
  }

  /** Forgets this key's tries (a successful login). */
  recordSuccess(counters: LimitCounters, key: string): Promise<void> {
    return counters.clear(this.bucket, key);
  }
}

/**
 * The key login tries are counted under. An IPv6 user usually holds a whole /64, so one address per guess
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

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const minutes = (seconds: number) => plural(Math.ceil(seconds / 60), "minute");

// ---------------- pages ----------------

function page(body: string): string {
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
${body}
</main>
</body>
</html>
`;
}

const alert = (message: string) => (message ? `<p class="message" role="alert">${escapeHtml(message)}</p>` : "");

function emailPage(next: string, message = "", email = ""): string {
  return page(`<form method="post" action="/login">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" value="${escapeHtml(email)}" autocomplete="email" maxlength="${MAX_EMAIL_LENGTH}" required autofocus>
${alert(message)}
<button type="submit">Email me a login code</button>
</form>
<p class="note">Deck Helper is invite only.</p>`);
}

function codePage(next: string, email: string, message = ""): string {
  return page(`<form method="post" action="/login/verify">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<input type="hidden" name="email" value="${escapeHtml(email)}">
<p class="note">If <strong>${escapeHtml(email)}</strong> has access, a ${CODE_LENGTH}-digit code is on its way. It expires in ${minutes(CODE_TTL_SECONDS)}.</p>
<label for="code">Code</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{${CODE_LENGTH}}" maxlength="${CODE_LENGTH}" required autofocus>
${alert(message)}
<button type="submit">Log in</button>
</form>
<p class="note"><a href="/login?next=${encodeURIComponent(next)}">Use a different email, or get a new code</a></p>`);
}

const LOGIN_CSS = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1013; color: #e8e6e3;
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { width: min(360px, calc(100vw - 32px)); padding: 28px; border: 1px solid #2a2c33; border-radius: 12px; background: #16171c; }
h1 { margin: 0 0 20px; font-size: 20px; font-weight: 600; }
form { display: grid; gap: 10px; }
label { font-size: 13px; color: #a9a7a3; }
input { width: 100%; padding: 9px 11px; border: 1px solid #34363e; border-radius: 8px; background: #0f1013; color: inherit; font: inherit; }
input[name=code] { letter-spacing: 0.3em; font-size: 18px; }
input:focus { outline: 2px solid #c9a227; outline-offset: 1px; }
button { margin-top: 6px; padding: 9px; border: 0; border-radius: 8px; background: #c9a227; color: #17140a; font: inherit; font-weight: 600; cursor: pointer; }
.message { margin: 0; color: #ff8a80; font-size: 13px; }
.note { margin: 14px 0 0; color: #a9a7a3; font-size: 13px; }
form .note { margin: 0 0 4px; }
a { color: #c9a227; }
`;

/**
 * A browser that follows a link from another site leaves out the SameSite=Strict cookie. This page reloads the
 * same address as a same-site navigation, which does carry the cookie, so a logged-in user isn't asked to log in.
 */
const SAME_SITE_RELOAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0"><meta name="robots" content="noindex"><title>Deck Helper</title></head><body></body></html>`;

// ---------------- wiring ----------------

export type AuthEnv = { Variables: { user: AccountUser } };

export interface AuthOptions {
  accounts: Accounts;
  /** The deck store a signed-in user's requests run against (their own decks only). */
  storeFor: (user: AccountUser) => DeckStore;
  /** Take the client address from X-Forwarded-For (only when the server is reachable through the proxy alone). */
  trustProxy?: boolean;
  /** Where the login limits are counted: the database (databaseLimitStore), so every site sharing it counts together. */
  limitStore: LimitStore;
  limits?: LoginLimits;
  /** Wrong codes from everyone together per hour before clients that sent them are paused (DEFAULT_WRONG_CODES_PER_HOUR). */
  wrongCodesPerHour?: number;
  now?: () => number;
}

/** The header the UI sends with every API call: the id of the account it loaded as (from /api/session). */
export const ACCOUNT_HEADER = "x-deck-helper-account";

/** Paths a logged-out browser may use: the login pages, what they need, and logout (harmless without a session). */
const PUBLIC_PATHS = new Set(["/login", "/login/verify", "/login.css", "/favicon.svg", "/logout"]);

/** The signed-in user. Only valid in routes behind installAuth's gate. */
export function currentUser(c: Context): AccountUser | undefined {
  return (c as Context<AuthEnv>).get("user");
}

/** Adds /login, /logout and a gate in front of every other route. Call before registering the app's routes. */
export function installAuth(app: Hono<any>, options: AuthOptions): void {
  const { accounts } = options;
  const now = options.now ?? Date.now;
  // the bucket names are what the counts are stored under (login_limits.bucket): keep them stable
  const clients = new LoginLimiter("tries-per-client", options.limits ?? DEFAULT_LIMITS, now);
  const codesPerEmail = new LoginLimiter("codes-per-email", EMAIL_LIMITS.codes, now);
  const codesPerEmailPerDay = new LoginLimiter("codes-per-email-per-day", EMAIL_LIMITS.codesPerDay, now);
  const wrongCodesPerEmail = new LoginLimiter("wrong-codes-per-email", EMAIL_LIMITS.wrongCodesPerDay, now);
  const wrongCodesOverall = new LoginLimiter("wrong-codes-overall", overallWrongCodes(options.wrongCodesPerHour ?? DEFAULT_WRONG_CODES_PER_HOUR), now);
  /** Clients that sent a wrong code for an email today (key: client and email): an email's pause applies to them. */
  const failedForEmail = new LoginLimiter("failed-for-email", failedWithin(DAY), now);
  /** Clients that sent a wrong code in the last hour: the everyone-together pause applies to them. */
  const failedLately = new LoginLimiter("failed-lately", failedWithin(HOUR), now);
  const EVERYONE = "everyone";
  const clientEmail = (client: string, email: string) => `${client} ${email}`;
  let warnedOverall = false;
  /** Seconds this client waits for this email's pause: 0 when the email isn't paused, or the client sent it no wrong code. */
  const emailPause = async (counters: LimitCounters, client: string, email: string) =>
    (await failedForEmail.retryAfter(counters, clientEmail(client, email))) ? wrongCodesPerEmail.retryAfter(counters, email) : 0;
  const hoursOrMinutes = (seconds: number) => (seconds > 3600 ? plural(Math.ceil(seconds / 3600), "hour") : minutes(seconds));
  const pausedForEmail = (wait: number) => `Too many wrong codes for this address today. Try again in ${hoursOrMinutes(wait)}.`;
  const noStore = { "Cache-Control": "no-store" };
  const appendCookies = (c: Context, cookies: string[]) => cookies.forEach((cookie) => c.header("Set-Cookie", cookie, { append: true }));
  /** Runs one check-and-record with the counts to itself (on every site sharing the store), dropping stale counts. */
  const withCounts = <T,>(fn: (counters: LimitCounters) => Promise<T>) =>
    options.limitStore.exclusive(async (counters) => {
      await counters.forgetBefore(now() - LONGEST_WINDOW);
      return fn(counters);
    });

  /** Checks the per-client limit and counts this try. Returns the seconds to wait, or 0. */
  const limited = async (counters: LimitCounters, client: string): Promise<number> => {
    const wait = await clients.retryAfter(counters, client);
    if (!wait) await clients.recordAttempt(counters, client);
    return wait;
  };
  const clientOf = (c: Context) => limitKey(clientAddress(c, !!options.trustProxy));
  const readForm = async (c: Context) => {
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const text = (key: string, max: number) => (typeof form[key] === "string" && (form[key] as string).length <= max ? (form[key] as string).trim() : "");
    return { next: safeNextPath(form.next), email: text("email", MAX_EMAIL_LENGTH).toLowerCase(), code: text("code", 16) };
  };

  app.use("*", async (c, next) => {
    if (PUBLIC_PATHS.has(c.req.path)) return next();
    const signedIn = await accounts.userFor(c.req.raw.headers);
    // A page binds its API calls to the account it loaded as (ACCOUNT_HEADER). After someone else logs in on the same
    // browser, an older tab's calls carry the old account: refuse them, so it can't show or edit the new account's
    // decks under the old account's view. The UI reloads on this answer.
    const bound = c.req.header(ACCOUNT_HEADER);
    if (signedIn && bound !== undefined && bound !== signedIn.user.id)
      return c.json({ error: "account_changed", message: "Someone else logged in on this browser. Reload the page." }, 409, noStore);
    if (signedIn) {
      appendCookies(c, signedIn.setCookies);
      c.set("user", signedIn.user);
      return withStore(options.storeFor(signedIn.user), () => service.withHttpsCoverLinks(() => next()));
    }
    if (c.req.path.startsWith("/api/")) return c.json({ error: "unauthorized", message: "Log in to use deck-helper." }, 401, noStore);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.text("Log in first.", 401, noStore);
    if (c.req.header("sec-fetch-site") === "cross-site") return c.html(SAME_SITE_RELOAD, 200, noStore);
    const url = new URL(c.req.url);
    return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, 302);
  });

  app.get("/login.css", (c) => c.body(LOGIN_CSS, 200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=300" }));

  app.get("/login", async (c) => {
    const next = safeNextPath(c.req.query("next"));
    if (await accounts.userFor(c.req.raw.headers)) return c.redirect(next, 303);
    return c.html(emailPage(next), 200, noStore);
  });

  const smallBody = bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.text("Request too large.", 413) });

  // Step 1: ask for a code. The answer is the same whether or not the email is allowlisted.
  app.post("/login", smallBody, async (c) => {
    const { next, email } = await readForm(c);
    const client = clientOf(c);
    const verdict = await withCounts(async (counters) => {
      const wait = await limited(counters, client);
      if (wait) return { wait, kind: "client" as const };
      if (!email) return { kind: "no-email" as const };
      const lockedWait = await emailPause(counters, client, email);
      if (lockedWait) return { wait: lockedWait, kind: "paused" as const };
      const emailWait = Math.max(await codesPerEmail.retryAfter(counters, email), await codesPerEmailPerDay.retryAfter(counters, email));
      if (emailWait) return { wait: emailWait, kind: "email" as const };
      await codesPerEmail.recordAttempt(counters, email);
      await codesPerEmailPerDay.recordAttempt(counters, email);
      return { kind: "send" as const };
    });
    const retry = (wait: number) => ({ ...noStore, "Retry-After": String(wait) });
    if (verdict.kind === "client") return c.html(emailPage(next, `Too many tries. Wait ${minutes(verdict.wait)} and try again.`, email), 429, retry(verdict.wait));
    if (verdict.kind === "no-email") return c.html(emailPage(next, "Type your email address."), 400, noStore);
    if (verdict.kind === "paused") return c.html(emailPage(next, pausedForEmail(verdict.wait), email), 429, retry(verdict.wait));
    if (verdict.kind === "email")
      return c.html(codePage(next, email, `Several codes were asked for already. Use the newest one, or wait ${hoursOrMinutes(verdict.wait)} for another.`), 429, retry(verdict.wait));
    await accounts.sendCode(email);
    return c.html(codePage(next, email), 200, noStore);
  });

  // Step 2: check the code and start a session.
  app.post("/login/verify", smallBody, async (c) => {
    const { next, email, code } = await readForm(c);
    const client = clientOf(c);
    const verdict = await withCounts(async (counters) => {
      const wait = await limited(counters, client);
      if (wait) return { wait, kind: "client" as const };
      const lockedWait = await emailPause(counters, client, email);
      if (lockedWait) return { wait: lockedWait, kind: "paused" as const };
      const busyWait = (await failedLately.retryAfter(counters, client)) ? await wrongCodesOverall.retryAfter(counters, EVERYONE) : 0;
      if (busyWait) return { wait: busyWait, kind: "busy" as const };
      // Count this check as a wrong code before running it, and take that back if it succeeds. Otherwise several
      // checks sent at once (to this site or another sharing the database) would all pass the pauses above before
      // the first failure was counted: the client is marked, and the pauses apply to it, from its first check on.
      await wrongCodesOverall.recordAttempt(counters, EVERYONE);
      await failedLately.recordAttempt(counters, client);
      if (email) {
        await wrongCodesPerEmail.recordAttempt(counters, email);
        await failedForEmail.recordAttempt(counters, clientEmail(client, email));
      }
      return { kind: "check" as const };
    });
    const retry = (wait: number) => ({ ...noStore, "Retry-After": String(wait) });
    if (verdict.kind === "client") return c.html(codePage(next, email, `Too many tries. Wait ${minutes(verdict.wait)} and try again.`), 429, retry(verdict.wait));
    if (verdict.kind === "paused") return c.html(emailPage(next, pausedForEmail(verdict.wait), email), 429, retry(verdict.wait));
    if (verdict.kind === "busy")
      return c.html(codePage(next, email, `Too many wrong codes lately. Wait ${minutes(verdict.wait)} and try again.`), 429, retry(verdict.wait));
    const result = await accounts.signIn(email, code.replace(/\s/g, ""));
    if (!result.ok) {
      const from = JSON.stringify(clientAddress(c, !!options.trustProxy));
      console.warn(`deck-helper: failed login code for ${JSON.stringify(email)} from ${from}`);
      const [overallPaused, emailPaused] = await withCounts(async (counters) => [
        (await wrongCodesOverall.retryAfter(counters, EVERYONE)) > 0,
        !!email && (await wrongCodesPerEmail.retryAfter(counters, email)) > 0,
      ]);
      if (overallPaused) {
        if (!warnedOverall)
          console.error(`deck-helper: SECURITY: wrong login codes from everyone together reached the hourly limit (DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR); clients that sent one are paused. Someone may be guessing, or the limit is too low for the member count.`);
        warnedOverall = true;
      } else warnedOverall = false;
      if (emailPaused)
        console.error(`deck-helper: SECURITY: ${EMAIL_LIMITS.wrongCodesPerDay.perClient} wrong codes for ${JSON.stringify(email)} in a day (last from ${from}); clients that sent them are paused for that address for up to 24 hours. Someone may be guessing.`);
      // one message for every failure (wrong, expired, used up, unknown email), so it tells nothing about the email
      return c.html(codePage(next, email, "That code is wrong or has expired."), 401, noStore);
    }
    await withCounts(async (counters) => {
      await wrongCodesOverall.release(counters, EVERYONE); // this check's reservation: successes never use up the overall limit
      await clients.recordSuccess(counters, client); // the code request and this check
      await wrongCodesPerEmail.recordSuccess(counters, email); // a typo or two earlier today doesn't count against them
      await failedForEmail.recordSuccess(counters, clientEmail(client, email));
      await failedLately.recordSuccess(counters, client);
    });
    appendCookies(c, result.setCookies);
    return c.redirect(next, 303);
  });

  app.post("/logout", async (c) => {
    const { revoked, setCookies } = await accounts.signOut(c.req.raw.headers);
    appendCookies(c, setCookies); // this browser is logged out either way
    if (!revoked)
      return c.html(page(`${alert("This browser is logged out, but the server couldn't end the session itself, so it stays valid until it expires. If someone else may have this device's cookies, ask the site's admin to end your sessions.")}
<p class="note"><a href="/login">Log in again</a></p>`), 500, noStore);
    return c.redirect("/login", 303);
  });
}
