import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { Agent } from "../agent.ts";
import { MAX_BODY_BYTES, createApp } from "../app.ts";
import { LoginLimiter, SESSION_COOKIE, Sessions, hashPassword, limitKey, parsePasswordHash, safeNextPath, verifyPassword, type AuthOptions } from "../auth.ts";

/** The lowest cost parsePasswordHash accepts, so the tests stay fast. */
const FAST = { log2N: 14, r: 8, p: 1 };
const PASSWORD = "correct horse battery staple";
const HOST = "deck.example";
const ORIGIN = `https://${HOST}`;

let restoreFetch: { mock: { restore(): void } };
before(() => {
  const root = mkdtempSync(join(tmpdir(), "dh-auth-test-"));
  process.env.DECKHELPER_DECKS_DIR = join(root, "decks");
  process.env.DECKHELPER_CACHE_DIR = join(root, "cache");
  restoreFetch = mock.method(globalThis, "fetch", async () => new Response("{}", { status: 404 })); // no network
});
after(() => restoreFetch.mock.restore());

const noClaude = () => new Agent(() => ({}) as unknown as Anthropic);

async function makeApp(extra: Partial<AuthOptions> = {}) {
  const passwordHash = parsePasswordHash(await hashPassword(PASSWORD, FAST));
  return createApp(noClaude(), { auth: { passwordHash, ...extra } });
}

/** A request as a browser on the app's own page sends it. */
function request(path: string, init: { method?: string; cookie?: string; headers?: Record<string, string>; body?: string } = {}) {
  const headers: Record<string, string> = { host: HOST, ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = init.cookie;
  const method = init.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    headers.origin ??= ORIGIN;
    headers["sec-fetch-site"] ??= "same-origin";
  }
  return new Request(`${ORIGIN}${path}`, { method, headers, body: init.body });
}

const loginForm = (password: string, next = "/") => new URLSearchParams({ password, next }).toString();
const formHeaders = { "content-type": "application/x-www-form-urlencoded" };

async function logIn(app: ReturnType<typeof createApp>, headers: Record<string, string> = {}): Promise<string> {
  const res = await app.request(request("/login", { method: "POST", headers: { ...formHeaders, ...headers }, body: loginForm(PASSWORD) }));
  assert.equal(res.status, 303);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const token = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(setCookie)?.[1];
  assert.ok(token, `no session cookie in ${setCookie}`);
  return `${SESSION_COOKIE}=${token}`;
}

describe("password hashes", () => {
  test("a hash verifies its password and nothing else", async () => {
    const hash = parsePasswordHash(await hashPassword(PASSWORD, FAST));
    assert.equal(await verifyPassword(PASSWORD, hash), true);
    assert.equal(await verifyPassword(`${PASSWORD} `, hash), false);
    assert.equal(await verifyPassword("", hash), false);
  });

  test("two hashes of one password differ (random salt) and hold no shell or .env specials", async () => {
    const first = await hashPassword(PASSWORD, FAST);
    const second = await hashPassword(PASSWORD, FAST);
    assert.notEqual(first, second);
    assert.match(first, /^scrypt:14:8:1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
  });

  test("malformed or weak hashes are refused", async () => {
    const good = await hashPassword(PASSWORD, FAST);
    const [, , , , salt, key] = good.split(":");
    for (const bad of ["", "nope", `bcrypt:14:8:1:${salt}:${key}`, `scrypt:10:8:1:${salt}:${key}`, `scrypt:14:8:1:${salt}`,
      `scrypt:14:8:1:${salt}:${key}AA`, `scrypt:14:8:1:c2FsdA:${key}`, `scrypt:14:8:1:${salt}:${key}$`, `scrypt:x:8:1:${salt}:${key}`])
      assert.throws(() => parsePasswordHash(bad), /not a valid hash/, bad);
  });
});

describe("next path after login", () => {
  test("only paths on this site", () => {
    assert.equal(safeNextPath("/#/deck/kenrith"), "/#/deck/kenrith");
    assert.equal(safeNextPath("/assets/x.js?y=1"), "/assets/x.js?y=1");
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "evil", "/login", "/a\r\nSet-Cookie: x", undefined, 42, "/".repeat(3000)])
      assert.equal(safeNextPath(bad), "/", String(bad));
  });
});

describe("login limits", () => {
  test("5 tries per client, then a wait until the oldest try leaves the window", () => {
    let now = 1_000_000;
    const limiter = new LoginLimiter({ perClient: 5, perClientWindowMs: 60_000, overall: 100, overallWindowMs: 3_600_000 }, () => now);
    for (let i = 0; i < 5; i++) {
      assert.equal(limiter.retryAfter("a"), 0);
      limiter.recordAttempt("a");
      now += 1000;
    }
    assert.equal(limiter.retryAfter("a"), 55);
    assert.equal(limiter.retryAfter("b"), 0, "other clients are not affected");
    now += 55_000;
    assert.equal(limiter.retryAfter("a"), 0);
  });

  test("a correct password clears the client's count", () => {
    const limiter = new LoginLimiter();
    for (let i = 0; i < 4; i++) limiter.recordAttempt("a");
    limiter.recordSuccess("a");
    for (let i = 0; i < 4; i++) limiter.recordAttempt("a");
    assert.equal(limiter.retryAfter("a"), 0);
  });

  test("correct passwords don't use up the overall budget", () => {
    const limiter = new LoginLimiter({ perClient: 5, perClientWindowMs: 60_000, overall: 3, overallWindowMs: 60_000 });
    for (let i = 0; i < 10; i++) {
      limiter.recordAttempt("owner");
      limiter.recordSuccess("owner");
    }
    assert.equal(limiter.retryAfter("someone"), 0);
  });

  test("an IPv6 /64 counts as one client; IPv4 and mapped IPv4 stay as they are", () => {
    assert.equal(limitKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
    assert.equal(limitKey("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
    assert.equal(limitKey("2001:db8::7"), "2001:db8:0:0::/64");
    assert.equal(limitKey("::1"), "0:0:0:0::/64");
    assert.equal(limitKey("fe80::1%eth0"), "fe80:0:0:0::/64");
    assert.equal(limitKey("::ffff:203.0.113.9"), "203.0.113.9");
    assert.equal(limitKey("203.0.113.9"), "203.0.113.9");
    assert.equal(limitKey("unknown"), "unknown");
    assert.equal(limitKey("1:2:3"), "1:2:3", "malformed addresses are kept whole");
  });

  test("the overall limit stops many clients together", () => {
    const limiter = new LoginLimiter({ perClient: 5, perClientWindowMs: 60_000, overall: 10, overallWindowMs: 60_000 });
    for (let i = 0; i < 10; i++) limiter.recordAttempt(`client-${i}`);
    assert.ok(limiter.retryAfter("someone-new") > 0);
  });
});

describe("sessions", () => {
  test("valid until they expire or are revoked; unknown tokens never are", () => {
    let now = 0;
    const sessions = new Sessions(1000, () => now);
    const token = sessions.create();
    assert.equal(sessions.isValid(token), true);
    assert.equal(sessions.isValid(`${token}x`), false);
    assert.equal(sessions.isValid(undefined), false);
    now = 1000;
    assert.equal(sessions.isValid(token), false);
    const other = sessions.create();
    sessions.revoke(other);
    assert.equal(sessions.isValid(other), false);
  });

  test("a sessions file keeps logins across restarts, holds only digests, and a new password ends them", () => {
    const file = join(mkdtempSync(join(tmpdir(), "dh-sessions-")), "sessions.json");
    const kept = new Sessions(60_000, Date.now, { file, scope: "password-1" });
    const token = kept.create();
    const loggedOut = kept.create();
    kept.revoke(loggedOut);
    const saved = readFileSync(file, "utf8");
    assert.ok(!saved.includes(token), "the file must not contain usable tokens");
    assert.equal(statSync(file).mode & 0o777, 0o600);

    const restarted = new Sessions(60_000, Date.now, { file, scope: "password-1" });
    assert.equal(restarted.isValid(token), true);
    assert.equal(restarted.isValid(loggedOut), false);
    assert.equal(new Sessions(60_000, Date.now, { file, scope: "password-2" }).isValid(token), false);
    assert.equal(new Sessions(1_000, Date.now, { file, scope: "password-1" }).isValid(token), false, "shorter session days apply to old sessions");
  });

  test("a damaged sessions file is ignored, not fatal", () => {
    const file = join(mkdtempSync(join(tmpdir(), "dh-sessions-")), "sessions.json");
    writeFileSync(file, "{not json");
    const original = console.warn;
    console.warn = () => {};
    try {
      assert.equal(new Sessions(60_000, Date.now, { file, scope: "x" }).isValid("anything"), false);
    } finally {
      console.warn = original;
    }
  });
});

describe("app with login", () => {
  test("everything but the login page needs a session", async () => {
    const app = await makeApp();
    const api = await app.request(request("/api/decks"));
    assert.equal(api.status, 401);
    assert.equal(api.headers.get("cache-control"), "no-store");
    assert.equal(((await api.json()) as { error: string }).error, "unauthorized");

    const page = await app.request(request("/deck?x=1"));
    assert.equal(page.status, 302);
    assert.equal(page.headers.get("location"), "/login?next=%2Fdeck%3Fx%3D1");

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await app.request(request("/api/decks/x", { method, headers: { "content-type": "application/json" }, body: "{}" }));
      assert.equal(res.status, 401, method);
    }

    const login = await app.request(request("/login"));
    assert.equal(login.status, 200);
    const html = await login.text();
    assert.match(html, /<form method="post" action="\/login">/);
    assert.match(login.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  });

  test("a link from another site reloads as a same-site navigation instead of asking to log in", async () => {
    const app = await makeApp();
    const res = await app.request(request("/", { headers: { "sec-fetch-site": "cross-site" } }));
    assert.equal(res.status, 200);
    assert.match(await res.text(), /http-equiv="refresh" content="0"/);
  });

  test("a wrong password is refused; the right one sets a locked-down cookie and goes to next", async () => {
    const app = await makeApp();
    const wrong = await app.request(request("/login", { method: "POST", headers: formHeaders, body: loginForm("nope", "/#/deck/a") }));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("set-cookie"), null);
    assert.match(await wrong.text(), /Wrong password/);

    const right = await app.request(request("/login", { method: "POST", headers: formHeaders, body: loginForm(PASSWORD, "/#/deck/a") }));
    assert.equal(right.status, 303);
    assert.equal(right.headers.get("location"), "/#/deck/a");
    const cookie = right.headers.get("set-cookie") ?? "";
    for (const attribute of [`${SESSION_COOKIE}=`, "HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(cookie.includes(attribute), `${attribute} in ${cookie}`);
    assert.ok(!/Domain=/i.test(cookie));
  });

  test("a session opens the API; logout closes it", async () => {
    const app = await makeApp();
    const cookie = await logIn(app);
    assert.deepEqual(await (await app.request(request("/api/session", { cookie }))).json(), { auth: true });
    assert.equal((await app.request(request("/api/decks", { cookie }))).status, 200);
    const created = await app.request(request("/api/decks", { method: "POST", cookie, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Auth Test" }) }));
    assert.equal(created.status, 200, await created.clone().text());

    const logout = await app.request(request("/logout", { method: "POST", cookie }));
    assert.equal(logout.status, 303);
    assert.equal((await app.request(request("/api/decks", { cookie }))).status, 401);
  });

  test("a forged cookie gets nothing", async () => {
    const app = await makeApp();
    await logIn(app);
    const res = await app.request(request("/api/decks", { cookie: `${SESSION_COOKIE}=${"A".repeat(43)}` }));
    assert.equal(res.status, 401);
  });

  test("other sites cannot use the session (CSRF), even with the cookie", async () => {
    const app = await makeApp();
    const cookie = await logIn(app);
    const body = JSON.stringify({ name: "CSRF" });
    const json = { "content-type": "text/plain" };
    const crossSite = await app.request(request("/api/decks", { method: "POST", cookie, body, headers: { ...json, "sec-fetch-site": "cross-site", origin: "https://evil.example" } }));
    assert.equal(crossSite.status, 403);
    const sameSiteOtherHost = await app.request(request("/api/decks", { method: "POST", cookie, body, headers: { ...json, "sec-fetch-site": "same-site", origin: "https://other.deck.example" } }));
    assert.equal(sameSiteOtherHost.status, 403);
    const badOrigin = await app.request(request("/api/decks", { method: "POST", cookie, body, headers: { ...json, origin: "https://evil.example" } }));
    assert.equal(badOrigin.status, 403);
    const nullOrigin = await app.request(request("/api/decks", { method: "POST", cookie, body, headers: { ...json, origin: "null" } }));
    assert.equal(nullOrigin.status, 403);
    const login = await app.request(request("/login", { method: "POST", headers: { ...formHeaders, origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: loginForm(PASSWORD) }));
    assert.equal(login.status, 403, "login CSRF");
  });

  test("next can't send the browser to another site, and is escaped in the page", async () => {
    const app = await makeApp();
    const res = await app.request(request("/login", { method: "POST", headers: formHeaders, body: loginForm(PASSWORD, "//evil.example/") }));
    assert.equal(res.headers.get("location"), "/");
    const page = await (await app.request(request(`/login?next=${encodeURIComponent('/"><script>alert(1)</script>')}`))).text();
    assert.ok(!page.includes("<script>alert(1)"));
    assert.ok(page.includes("&quot;&gt;&lt;script&gt;"));
  });

  test("after 5 wrong tries even the right password waits", async () => {
    const app = await makeApp();
    for (let i = 0; i < 5; i++) await app.request(request("/login", { method: "POST", headers: formHeaders, body: loginForm("wrong") }));
    const res = await app.request(request("/login", { method: "POST", headers: formHeaders, body: loginForm(PASSWORD) }));
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    assert.equal(res.headers.get("set-cookie"), null);
  });

  test("behind a proxy, limits follow the address the proxy saw, not one the client wrote", async () => {
    const app = await makeApp({ trustProxy: true });
    const from = (forwarded: string) => ({ ...formHeaders, "x-forwarded-for": forwarded });
    // the attacker rotates a fake first entry; the proxy appends the real address last
    for (let i = 0; i < 5; i++) await app.request(request("/login", { method: "POST", headers: from(`10.0.0.${i}, 203.0.113.9`), body: loginForm("wrong") }));
    const attacker = await app.request(request("/login", { method: "POST", headers: from("10.0.0.99, 203.0.113.9"), body: loginForm(PASSWORD) }));
    assert.equal(attacker.status, 429);
    await logIn(app, { "x-forwarded-for": "198.51.100.7" }); // someone else is unaffected
  });

  test("rotating addresses inside one IPv6 /64 doesn't reset the limit", async () => {
    const app = await makeApp({ trustProxy: true });
    const from = (address: string) => ({ ...formHeaders, "x-forwarded-for": address });
    for (let i = 1; i <= 5; i++) await app.request(request("/login", { method: "POST", headers: from(`2001:db8:5:6::${i}`), body: loginForm("wrong") }));
    const next = await app.request(request("/login", { method: "POST", headers: from("2001:db8:5:6::99"), body: loginForm("wrong") }));
    assert.equal(next.status, 429);
  });

  test("oversized bodies are refused", async () => {
    const app = await makeApp();
    const cookie = await logIn(app);
    const big = await app.request(request("/api/scan", { method: "POST", cookie, headers: { "content-type": "application/json", "content-length": String(MAX_BODY_BYTES + 1) }, body: "{}" }));
    assert.equal(big.status, 413);
    const bigLogin = await app.request(request("/login", { method: "POST", headers: { ...formHeaders, "content-length": "100000" }, body: loginForm(PASSWORD) }));
    assert.equal(bigLogin.status, 413);
  });
});

describe("app without login (local use)", () => {
  test("says so, and still refuses cross-site writes", async () => {
    const app = createApp(noClaude());
    assert.deepEqual(await (await app.request(request("/api/session"))).json(), { auth: false });
    const res = await app.request(request("/api/decks", { method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ name: "x" }) }));
    assert.equal(res.status, 403);
  });

  test("sends security headers", async () => {
    const res = await createApp(noClaude()).request(request("/api/formats"));
    const csp = res.headers.get("content-security-policy") ?? "";
    for (const directive of ["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"])
      assert.ok(csp.includes(directive), `${directive} in ${csp}`);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "same-origin"); // "no-referrer" would turn form posts' Origin into "null"
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
  });
});
