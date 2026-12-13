import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { setDefaultStore } from "@deck-helper/core";
import { CODE_LENGTH, openAccounts } from "../accounts.ts";
import { MAX_BODY_BYTES, createApp, hostAllowed } from "../app.ts";
import { DEFAULT_WRONG_CODES_PER_HOUR, EMAIL_LIMITS, LoginLimiter, limitKey, safeNextPath } from "../auth.ts";
import { databaseLimitStore, memoryLimitStore, type LimitCounters, type LimitStore } from "../limits.ts";
import { withDailyLimit } from "../mail.ts";
import {
  SESSION_COOKIE, askCode, form, formHeaders, hostedApp, localRequest, logIn, noClaude, request, secondSite, sendCode, sessionCookie, testDatabase,
} from "./hosted.ts";

let restoreFetch: { mock: { restore(): void } };
before(() => {
  const root = mkdtempSync(join(tmpdir(), "dh-auth-test-"));
  process.env.DECKHELPER_DECKS_DIR = join(root, "decks");
  process.env.DECKHELPER_CACHE_DIR = join(root, "cache");
  process.env.DECKHELPER_DATABASE_URL = ""; // never a developer's real database
  restoreFetch = mock.method(globalThis, "fetch", async () => new Response("{}", { status: 404 })); // no network
  setDefaultStore(null); // as in hosted mode: deck code outside a signed-in request must fail
});
after(() => {
  restoreFetch.mock.restore();
  setDefaultStore(undefined);
});

const wrongCode = (code: string) => String((Number(code) + 1) % 10 ** CODE_LENGTH).padStart(CODE_LENGTH, "0");
const ZEROS = "0".repeat(CODE_LENGTH);

/** Runs fn with console.warn and console.error captured (failed logins are logged); returns what error got. */
async function quietly(fn: () => Promise<void>): Promise<string[]> {
  const warn = mock.method(console, "warn", () => {});
  const error = mock.method(console, "error", () => {});
  try {
    await fn();
    return error.mock.calls.map((call) => String(call.arguments[0]));
  } finally {
    warn.mock.restore();
    error.mock.restore();
  }
}

describe("next path after login", () => {
  test("only paths on this site", () => {
    assert.equal(safeNextPath("/#/deck/kenrith"), "/#/deck/kenrith");
    assert.equal(safeNextPath("/assets/x.js?y=1"), "/assets/x.js?y=1");
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "evil", "/login", "/login/verify", "/a\r\nSet-Cookie: x", undefined, 42, "/".repeat(3000)])
      assert.equal(safeNextPath(bad), "/", String(bad));
  });
});

describe("login limits", () => {
  const counted = <T,>(store: LimitStore, fn: (counters: LimitCounters) => Promise<T>) => store.exclusive(fn);

  test("N tries per client, then a wait until the oldest try leaves the window", async () => {
    let now = 1_000_000;
    const limiter = new LoginLimiter("test", { perClient: 5, perClientWindowMs: 60_000 }, () => now);
    await counted(memoryLimitStore(), async (counters) => {
      for (let i = 0; i < 5; i++) {
        assert.equal(await limiter.retryAfter(counters, "a"), 0);
        await limiter.recordAttempt(counters, "a");
        now += 1000;
      }
      assert.equal(await limiter.retryAfter(counters, "a"), 55);
      assert.equal(await limiter.retryAfter(counters, "b"), 0, "other clients are not affected");
      now += 55_000;
      assert.equal(await limiter.retryAfter(counters, "a"), 0);
    });
  });

  test("release takes back only the newest try; success forgets the key", async () => {
    const limiter = new LoginLimiter("test", { perClient: 2, perClientWindowMs: 60_000 });
    await counted(memoryLimitStore(), async (counters) => {
      await limiter.recordAttempt(counters, "a");
      await limiter.recordAttempt(counters, "a");
      assert.ok((await limiter.retryAfter(counters, "a")) > 0);
      await limiter.release(counters, "a");
      assert.equal(await limiter.retryAfter(counters, "a"), 0);
      await limiter.recordAttempt(counters, "a");
      await limiter.recordAttempt(counters, "b");
      await limiter.recordSuccess(counters, "a");
      assert.deepEqual(await counters.times("test", "a", 0), []);
      assert.equal((await counters.times("test", "b", 0)).length, 1, "other keys are kept");
    });
  });

  test("two sites on one database count together", async () => {
    const { pool } = await testDatabase();
    const prod = databaseLimitStore(pool), dev = databaseLimitStore(pool);
    const limiter = new LoginLimiter("test", { perClient: 3, perClientWindowMs: 60_000 });
    await counted(prod, (c) => limiter.recordAttempt(c, "bob@example.com"));
    await counted(dev, (c) => limiter.recordAttempt(c, "bob@example.com"));
    assert.equal(await counted(prod, (c) => limiter.retryAfter(c, "bob@example.com")), 0);
    await counted(prod, (c) => limiter.recordAttempt(c, "bob@example.com"));
    assert.ok((await counted(dev, (c) => limiter.retryAfter(c, "bob@example.com"))) > 0, "dev sees prod's tries");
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

});

describe("hosted app: login", () => {
  test("everything but the login pages needs a session", async () => {
    const { app } = await hostedApp();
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
    assert.match(await login.text(), /<form method="post" action="\/login">/);
    assert.match(login.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  });

  test("a link from another site reloads as a same-site navigation instead of asking to log in", async () => {
    const { app } = await hostedApp();
    const res = await app.request(request("/", { headers: { "sec-fetch-site": "cross-site" } }));
    assert.equal(res.status, 200);
    assert.match(await res.text(), /http-equiv="refresh" content="0"/);
  });

  test("an email that isn't allowlisted gets the same page, and no email and no account", async () => {
    const { app, accounts, codes } = await hostedApp();
    const known = await askCode(app, "bob@example.com");
    const unknown = await askCode(app, "mallory@example.com");
    assert.equal(known.status, unknown.status);
    assert.equal((await known.text()).replaceAll("bob@example.com", "X"), (await unknown.text()).replaceAll("mallory@example.com", "X"));
    assert.ok(codes.has("bob@example.com"));
    assert.ok(!codes.has("mallory@example.com"), "no code goes to an address without access");
    const guess = await sendCode(app, "mallory@example.com", "12345678");
    assert.equal(guess.status, 401);
    assert.equal(sessionCookie(guess), undefined);
    assert.equal(await accounts.findUser("mallory@example.com"), null, "logging in never creates an account");
  });

  test("a wrong code is refused; the right one sets a locked-down cookie and goes to next", async () => {
    const { app, codes } = await hostedApp();
    await askCode(app, "Bob@Example.com ", {}, "/#/deck/a"); // case and spaces don't matter
    const code = codes.get("bob@example.com")!;
    const wrong = await sendCode(app, "bob@example.com", wrongCode(code), {}, "/#/deck/a");
    assert.equal(wrong.status, 401);
    assert.equal(sessionCookie(wrong), undefined);
    assert.match(await wrong.text(), /wrong or has expired/);

    const right = await sendCode(app, "bob@example.com", code, {}, "/#/deck/a");
    assert.equal(right.status, 303);
    assert.equal(right.headers.get("location"), "/#/deck/a");
    const cookie = sessionCookie(right) ?? "";
    assert.ok(cookie.startsWith("__Host-"), "__Host- cookies can't be set or overwritten by a sibling subdomain");
    for (const attribute of [`${SESSION_COOKIE}=`, "HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(cookie.includes(attribute), `${attribute} in ${cookie}`);
    assert.ok(!/Domain=/i.test(cookie), "a __Host- cookie must have no Domain");
    assert.equal((await sendCode(app, "bob@example.com", code)).status, 401, "a code works once");
  });

  test("after 3 wrong codes the code is dead, even the right one", async () => {
    const { app, codes } = await hostedApp();
    await askCode(app, "bob@example.com");
    const code = codes.get("bob@example.com")!;
    for (let i = 0; i < 3; i++) assert.equal((await sendCode(app, "bob@example.com", wrongCode(code))).status, 401);
    const late = await sendCode(app, "bob@example.com", code);
    assert.equal(late.status, 401);
    assert.equal(sessionCookie(late), undefined);
  });

  test("a used-up code looks exactly like a wrong code for an email without access", async () => {
    const { app, codes } = await hostedApp();
    await askCode(app, "bob@example.com");
    await askCode(app, "mallory@example.com");
    const code = codes.get("bob@example.com")!;
    for (let i = 0; i < 4; i++) {
      const known = await sendCode(app, "bob@example.com", wrongCode(code));
      const unknown = await sendCode(app, "mallory@example.com", wrongCode(code));
      assert.equal(known.status, unknown.status, `try ${i + 1}`);
      assert.equal((await known.text()).replaceAll("bob@example.com", "X"), (await unknown.text()).replaceAll("mallory@example.com", "X"), `try ${i + 1}`);
    }
  });

  test("10 wrong codes in a day pause that email for the clients that sent them, known or not, and say so in the log", async () => {
    let now = Date.parse("2026-12-10T12:00:00Z");
    const hosted = await hostedApp({ trustProxy: true, now: () => now });
    const from = (i: number) => ({ "x-forwarded-for": `198.51.100.${i}` }); // a different client each time
    const errors = await quietly(async () => {
      for (const email of ["bob@example.com", "mallory@example.com"]) {
        for (let i = 0; i < EMAIL_LIMITS.wrongCodesPerDay.perClient; i++) {
          assert.equal((await sendCode(hosted.app, email, ZEROS, from(i))).status, 401);
          now += 60_000;
        }
        for (const i of [0, 9]) {
          assert.equal((await askCode(hosted.app, email, from(i))).status, 429, `no new code for ${email} from a guessing client`);
          assert.equal((await sendCode(hosted.app, email, ZEROS, from(i))).status, 429);
        }
      }
    });
    assert.ok(errors.some((line) => /SECURITY: 10 wrong codes for "bob@example.com"/.test(line)), errors.join("\n"));
    now += 24 * 3600_000;
    await logIn(hosted, "bob@example.com", from(0)); // a day later it works again, even from a guessing client
  });

  test("wrong codes from strangers can't lock a member out: their own client still logs in", async () => {
    const hosted = await hostedApp({ trustProxy: true });
    await quietly(async () => {
      for (let i = 0; i < EMAIL_LIMITS.wrongCodesPerDay.perClient + 5; i++)
        await sendCode(hosted.app, "bob@example.com", ZEROS, { "x-forwarded-for": `198.51.100.${i}` });
    });
    await logIn(hosted, "bob@example.com", { "x-forwarded-for": "203.0.113.7" });
  });

  test("past an email's pause, a guesser gets at most one wrong code per new client", async () => {
    const hosted = await hostedApp({ trustProxy: true });
    await quietly(async () => {
      for (let i = 0; i < EMAIL_LIMITS.wrongCodesPerDay.perClient; i++)
        await sendCode(hosted.app, "bob@example.com", ZEROS, { "x-forwarded-for": "198.51.100.1" });
      const fresh = { "x-forwarded-for": "198.51.100.2" };
      assert.equal((await sendCode(hosted.app, "bob@example.com", ZEROS, fresh)).status, 401);
      assert.equal((await sendCode(hosted.app, "bob@example.com", ZEROS, fresh)).status, 429);
    });
  });

  test("checks sent all at once from a new client still get one wrong code past a pause, not one each", async () => {
    // the email's pause
    const hosted = await hostedApp({ trustProxy: true });
    await quietly(async () => {
      for (let i = 0; i < EMAIL_LIMITS.wrongCodesPerDay.perClient; i++)
        await sendCode(hosted.app, "bob@example.com", ZEROS, { "x-forwarded-for": "198.51.100.1" });
      const fresh = { "x-forwarded-for": "198.51.100.2" };
      const statuses = (await Promise.all(Array.from({ length: 5 }, () => sendCode(hosted.app, "bob@example.com", ZEROS, fresh)))).map((r) => r.status);
      assert.deepEqual(statuses.sort(), [401, 429, 429, 429, 429]);
    });
    // the everyone-together pause
    const busy = await hostedApp({ trustProxy: true, wrongCodesPerHour: 1 });
    await quietly(async () => {
      assert.equal((await sendCode(busy.app, "guess@example.com", ZEROS, { "x-forwarded-for": "198.51.100.1" })).status, 401);
      const fresh = { "x-forwarded-for": "198.51.100.3" };
      const statuses = (await Promise.all(Array.from({ length: 5 }, (_, i) => sendCode(busy.app, `guess${i}@example.com`, ZEROS, fresh)))).map((r) => r.status);
      assert.deepEqual(statuses.sort(), [401, 429, 429, 429, 429]);
    });
  });

  test("a successful login forgives that email's earlier wrong codes", async () => {
    const hosted = await hostedApp({ trustProxy: true });
    await quietly(async () => {
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < EMAIL_LIMITS.wrongCodesPerDay.perClient - 1; i++) await sendCode(hosted.app, "bob@example.com", ZEROS, { "x-forwarded-for": `198.51.100.${round * 10 + i}` });
        await logIn(hosted, "bob@example.com", { "x-forwarded-for": `203.0.113.${round}` });
      }
    });
  });

  test("one address gets at most 10 codes a day, however slowly they're asked for", async () => {
    let now = Date.parse("2026-12-10T12:00:00Z");
    const { app, codes } = await hostedApp({ trustProxy: true, now: () => now });
    for (let i = 0; i < EMAIL_LIMITS.codesPerDay.perClient; i++) {
      codes.clear();
      assert.equal((await askCode(app, "bob@example.com", { "x-forwarded-for": `198.51.100.${i}` })).status, 200);
      assert.ok(codes.has("bob@example.com"));
      now += 16 * 60_000; // past the 15-minute limit each time
    }
    codes.clear();
    assert.equal((await askCode(app, "bob@example.com", { "x-forwarded-for": "198.51.100.99" })).status, 429);
    assert.ok(!codes.has("bob@example.com"));
  });

  test(`${DEFAULT_WRONG_CODES_PER_HOUR} wrong codes in an hour pause code checks for the clients that sent them, and only them`, async () => {
    const hosted = await hostedApp({ trustProxy: true });
    const errors = await quietly(async () => {
      // 9 tries per client, each guessing a different email: no per-client or per-email limit is hit
      const guesser = (i: number) => ({ "x-forwarded-for": `198.51.100.${Math.floor(i / 9)}` });
      for (let i = 0; i < DEFAULT_WRONG_CODES_PER_HOUR; i++)
        assert.equal((await sendCode(hosted.app, `guess${i}@example.com`, ZEROS, guesser(i))).status, 401);
      const blocked = await sendCode(hosted.app, "bob@example.com", ZEROS, { "x-forwarded-for": "198.51.100.0" });
      assert.equal(blocked.status, 429);
      assert.match(await blocked.text(), /Too many wrong codes lately/);
      // a client that sent no wrong code isn't held back
      await logIn(hosted, "bob@example.com", { "x-forwarded-for": "203.0.113.2" });
    });
    assert.ok(errors.some((line) => /SECURITY: wrong login codes from everyone together/.test(line)), errors.join("\n"));
  });

  test("the everyone-together limit can be raised for more members", async () => {
    const hosted = await hostedApp({ trustProxy: true, wrongCodesPerHour: DEFAULT_WRONG_CODES_PER_HOUR * 2 });
    await quietly(async () => {
      for (let i = 0; i < DEFAULT_WRONG_CODES_PER_HOUR + 1; i++)
        await sendCode(hosted.app, `guess${i}@example.com`, ZEROS, { "x-forwarded-for": `198.51.100.${Math.floor(i / 10)}` });
      // one more wrong code from a client that already sent some is still checked (401), not paused (429)
      assert.equal((await sendCode(hosted.app, "bob@example.com", ZEROS, { "x-forwarded-for": "198.51.100.5" })).status, 401);
    });
  });

  test("an expired code is refused, and codes are stored hashed", async () => {
    const { app, codes, pool } = await hostedApp();
    await askCode(app, "bob@example.com");
    const code = codes.get("bob@example.com")!;
    const { rows: stored } = await pool.query<{ value: string }>("SELECT value FROM verification");
    assert.ok(stored.length && stored.every((row) => !row.value.includes(code)), "the database never holds the code itself");
    await pool.query(`UPDATE verification SET "expiresAt" = $1`, [new Date(Date.now() - 1000)]);
    assert.equal((await sendCode(app, "bob@example.com", code)).status, 401);
  });

  test("a session opens the API; logout closes it", async () => {
    const hosted = await hostedApp();
    const { app } = hosted;
    const cookie = await logIn(hosted, "bob@example.com");
    const bobId = (await hosted.accounts.findUser("bob@example.com"))!.id;
    assert.deepEqual(await (await app.request(request("/api/session", { cookie }))).json(), {
      auth: true, account: bobId, user: { email: "bob@example.com", role: "member" },
    });
    assert.equal((await app.request(request("/api/decks", { cookie }))).status, 200);
    const created = await app.request(request("/api/decks", { method: "POST", cookie, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Auth Test" }) }));
    assert.equal(created.status, 200, await created.clone().text());

    const logout = await app.request(request("/logout", { method: "POST", cookie }));
    assert.equal(logout.status, 303);
    assert.ok(logout.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/i.test(c)), "the cookie is expired");
    assert.equal((await hosted.pool.query(`SELECT 1 FROM "session"`)).rows.length, 0, "the session is gone from the database");
    assert.equal((await app.request(request("/api/decks", { cookie }))).status, 401);
  });

  test("logout that can't end the session on the server still logs the browser out, and says so", async () => {
    const hosted = await hostedApp();
    const cookie = await logIn(hosted, "bob@example.com");
    await hosted.pool.query(`ALTER TABLE "session" RENAME TO session_away`); // the accounts database fails
    let logout: Response;
    const errors = await quietly(async () => {
      logout = await hosted.app.request(request("/logout", { method: "POST", cookie }));
    });
    await hosted.pool.query(`ALTER TABLE session_away RENAME TO "session"`);
    assert.equal(logout!.status, 500);
    assert.ok(logout!.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/i.test(c)), "the cookie is expired anyway");
    assert.match(await logout!.text(), /couldn.*t end the session/);
    assert.ok(errors.some((line) => /couldn't end a session/.test(line)), errors.join("\n"));
  });

  test("a tab still open as one account can't touch another's decks after a switch on the same browser", async () => {
    const hosted = await hostedApp();
    const { app } = hosted;
    // both have a deck with the same slug
    const alice = await logIn(hosted, "alice@example.com");
    const aliceId = (await hosted.accounts.findUser("alice@example.com"))!.id;
    const create = (cookie: string, notes: string) =>
      app.request(request("/api/decks", { method: "POST", cookie, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Same Name", notes }) }));
    assert.equal((await create(alice, "alice's")).status, 200);
    const bob = await logIn(hosted, "bob@example.com");
    const bobId = (await hosted.accounts.findUser("bob@example.com"))!.id;
    assert.equal((await create(bob, "bob's")).status, 200);

    // Alice's tab (bound to her account) now sends the browser's cookie, which is Bob's
    const fromAlicesTab = (path: string, init: { method?: string; body?: string } = {}) =>
      app.request(request(path, { ...init, cookie: bob, headers: { "content-type": "application/json", "x-deck-helper-account": aliceId } }));
    for (const [path, init] of [
      ["/api/decks/same-name", {}],
      ["/api/decks/same-name", { method: "PATCH", body: JSON.stringify({ notes: "edited from alice's tab" }) }],
      ["/api/decks/same-name", { method: "DELETE" }],
    ] as const) {
      const res = await fromAlicesTab(path, init);
      assert.equal(res.status, 409, `${init.method ?? "GET"} ${path}`);
      assert.equal(((await res.json()) as { error: string }).error, "account_changed");
    }
    assert.equal((await (await hosted.storeOf("bob@example.com")).get("same-name"))!.data.notes, "bob's", "bob's deck untouched");
    assert.equal((await (await hosted.storeOf("alice@example.com")).get("same-name"))!.data.notes, "alice's");
    // the same call bound to the account that is signed in goes through
    const own = await app.request(request("/api/decks/same-name", { cookie: bob, headers: { "x-deck-helper-account": bobId } }));
    assert.equal(own.status, 200);
  });

  test("removing someone, or changing their role, ends their sessions at once", async () => {
    const hosted = await hostedApp();
    const bob = await logIn(hosted, "bob@example.com");
    await hosted.accounts.setRole("bob@example.com", "admin");
    assert.equal((await hosted.app.request(request("/api/decks", { cookie: bob }))).status, 401);
    const again = await logIn(hosted, "bob@example.com");
    await hosted.accounts.removeUser("bob@example.com");
    assert.equal((await hosted.app.request(request("/api/decks", { cookie: again }))).status, 401);
    hosted.codes.clear();
    await askCode(hosted.app, "bob@example.com");
    assert.ok(!hosted.codes.has("bob@example.com"), "no new code after removal");
  });

  test("a forged or tampered cookie gets nothing", async () => {
    const hosted = await hostedApp();
    const cookie = await logIn(hosted, "bob@example.com");
    const [name, value] = cookie.split("=");
    const [token, signature] = decodeURIComponent(value).split(".");
    for (const forged of [`${name}=${"A".repeat(32)}`, `${name}=${encodeURIComponent(`${token}.${"A".repeat(signature.length)}`)}`, `${name}=${token}`]) {
      const res = await hosted.app.request(request("/api/decks", { cookie: forged }));
      assert.equal(res.status, 401, forged);
    }
  });

  test("other sites cannot use the session (CSRF), even with the cookie", async () => {
    const hosted = await hostedApp();
    const { app } = hosted;
    const cookie = await logIn(hosted, "bob@example.com");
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
    const login = await askCode(app, "bob@example.com", { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    assert.equal(login.status, 403, "login CSRF");
  });

  test("next can't send the browser to another site, and is escaped in the page", async () => {
    const { app, codes } = await hostedApp();
    await askCode(app, "bob@example.com");
    const res = await sendCode(app, "bob@example.com", codes.get("bob@example.com")!, {}, "//evil.example/");
    assert.equal(res.headers.get("location"), "/");
    const page = await (await app.request(request(`/login?next=${encodeURIComponent('/"><script>alert(1)</script>')}`))).text();
    assert.ok(!page.includes("<script>alert(1)"));
    assert.ok(page.includes("&quot;&gt;&lt;script&gt;"));
    const emailPage = await (await askCode(app, '"><script>x</script>@example.com')).text();
    assert.ok(!emailPage.includes("<script>x"));
  });

  test("one address gets at most 3 codes per 15 minutes, from any client", async () => {
    const { app, codes } = await hostedApp({ trustProxy: true });
    for (let i = 1; i <= 3; i++) {
      codes.clear();
      assert.equal((await askCode(app, "bob@example.com", { "x-forwarded-for": `198.51.100.${i}` })).status, 200);
      assert.ok(codes.has("bob@example.com"));
    }
    codes.clear();
    const fourth = await askCode(app, "bob@example.com", { "x-forwarded-for": "198.51.100.9" });
    assert.equal(fourth.status, 429);
    assert.ok(!codes.has("bob@example.com"), "no fourth email");
    // the same answer for an address without access: the limit says nothing about who is allowed
    for (let i = 0; i < 3; i++) await askCode(app, "mallory@example.com", { "x-forwarded-for": `198.51.100.${20 + i}` });
    assert.equal((await askCode(app, "mallory@example.com", { "x-forwarded-for": "198.51.100.30" })).status, 429);
  });

  test("after 10 tries a client waits, even with the right code", async () => {
    const { app, codes } = await hostedApp();
    await askCode(app, "bob@example.com");
    const code = codes.get("bob@example.com")!;
    for (let i = 0; i < 9; i++) await sendCode(app, "alice@example.com", ZEROS);
    const res = await sendCode(app, "bob@example.com", code);
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    assert.equal(sessionCookie(res), undefined);
  });

  test("behind a proxy, limits follow the address the proxy saw, not one the client wrote", async () => {
    const hosted = await hostedApp({ trustProxy: true });
    const from = (forwarded: string) => ({ "x-forwarded-for": forwarded });
    // the attacker rotates a fake first entry; the proxy appends the real address last. Each try names a different
    // email, so only the per-client limit can be what stops the 11th.
    for (let i = 0; i < 10; i++) await sendCode(hosted.app, `guess${i}@example.com`, ZEROS, from(`10.0.0.${i}, 203.0.113.9`));
    assert.equal((await sendCode(hosted.app, "guess99@example.com", ZEROS, from("10.0.0.99, 203.0.113.9"))).status, 429);
    await logIn(hosted, "alice@example.com", from("198.51.100.7")); // someone else is unaffected
  });

  test("rotating addresses inside one IPv6 /64 doesn't reset the limit", async () => {
    const { app } = await hostedApp({ trustProxy: true });
    for (let i = 1; i <= 10; i++) await sendCode(app, `guess${i}@example.com`, ZEROS, { "x-forwarded-for": `2001:db8:5:6::${i}` });
    assert.equal((await sendCode(app, "guess99@example.com", ZEROS, { "x-forwarded-for": "2001:db8:5:6::99" })).status, 429);
  });

  test("oversized bodies are refused", async () => {
    const hosted = await hostedApp();
    const cookie = await logIn(hosted, "bob@example.com");
    const big = await hosted.app.request(request("/api/scan", { method: "POST", cookie, headers: { "content-type": "application/json", "content-length": String(MAX_BODY_BYTES + 1) }, body: "{}" }));
    assert.equal(big.status, 413);
    const bigLogin = await hosted.app.request(request("/login", { method: "POST", headers: { ...formHeaders, "content-length": "100000" }, body: form({ email: "bob@example.com" }) }));
    assert.equal(bigLogin.status, 413);
  });

  test("server paths are for admins only", async () => {
    const hosted = await hostedApp();
    const config = async (email: string) => (await (await hosted.app.request(request("/api/config", { cookie: await logIn(hosted, email) }))).json()) as Record<string, unknown>;
    const member = await config("bob@example.com");
    assert.ok(!JSON.stringify(member).includes(tmpdir()), "no server paths for members");
    assert.ok("agent" in member && !("decks_dir" in member));
    const admin = await config("alice@example.com");
    assert.ok(Object.keys(admin).length > Object.keys(member).length);
  });
});

describe("app without accounts (local use)", () => {
  test("says so, and still refuses cross-site writes", async () => {
    const app = createApp(noClaude());
    assert.deepEqual(await (await app.request(localRequest("/api/session"))).json(), { auth: false, account: null, user: null });
    const res = await app.request(localRequest("/api/decks", { method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ name: "x" }) }));
    assert.equal(res.status, 403);
  });

  test("DNS rebinding: a host name the server doesn't know is refused, even with a matching Origin", async () => {
    const app = createApp(noClaude());
    // evil.example resolves to 127.0.0.1, so the browser sends its name as both Host and Origin
    const rebound = { host: "evil.example:8787", origin: "http://evil.example:8787" };
    assert.equal((await app.request(localRequest("/api/decks", { headers: rebound }))).status, 421);
    assert.equal((await app.request(localRequest("/api/decks", { method: "POST", headers: { ...rebound, "content-type": "application/json" }, body: "{}" }))).status, 421);
    for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787", "192.168.1.20:8787", "app.localhost"])
      assert.equal((await app.request(localRequest("/api/formats", { headers: { host } }))).status, 200, host);
    const lan = createApp(noClaude(), { allowedHosts: ["MyPC.local"] });
    assert.equal((await lan.request(localRequest("/api/formats", { headers: { host: "mypc.local:8787" } }))).status, 200, "listed names work");
    assert.equal((await lan.request(localRequest("/api/formats", { headers: { host: "mypc.local.evil.example" } }))).status, 421);
  });

  test("hostAllowed", () => {
    assert.equal(hostAllowed(undefined), false);
    assert.equal(hostAllowed(""), false);
    assert.equal(hostAllowed("a b"), false);
    assert.equal(hostAllowed("deck.example", ["deck.example"]), true);
    assert.equal(hostAllowed("deck.example:443", ["deck.example"]), true);
    assert.equal(hostAllowed("sub.deck.example", ["deck.example"]), false);
    assert.equal(hostAllowed("localhost.evil.example"), false);
    assert.equal(hostAllowed("127.0.0.1.nip.io"), false);
  });

  test("sends security headers", async () => {
    const res = await createApp(noClaude()).request(localRequest("/api/formats"));
    const csp = res.headers.get("content-security-policy") ?? "";
    for (const directive of ["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"])
      assert.ok(csp.includes(directive), `${directive} in ${csp}`);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "same-origin"); // "no-referrer" would turn form posts' Origin into "null"
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
  });

  test("cover links: http images are allowed locally; a hosted site takes and shows https only", async () => {
    const imgSrc = (res: Response) => / img-src ([^;]*)/.exec(res.headers.get("content-security-policy") ?? "")?.[1] ?? "";
    const local = imgSrc(await createApp(noClaude()).request(localRequest("/api/formats")));
    assert.match(local, /(^| )http:( |$)/, "a cover from an image server on the LAN still shows");
    assert.match(local, /(^| )https:( |$)/);

    const hosted = await hostedApp();
    const cookie = await logIn(hosted, "bob@example.com");
    const call = (path: string, method: string, body?: unknown) => hosted.app.request(request(path, {
      method, cookie, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const page = await call("/api/formats", "GET");
    assert.doesNotMatch(imgSrc(page), /(^| )http:( |$)/);
    assert.equal((await call("/api/decks", "POST", { name: "Linked" })).status, 200);
    const http = await call("/api/decks/linked/cover", "PUT", { url: "http://images.lan/krenko.png" });
    assert.equal(http.status, 400);
    assert.match(((await http.json()) as { message: string }).message, /https/);
    assert.equal((await call("/api/decks/linked/cover", "PUT", { url: "https://images.example/krenko.png" })).status, 200);
  });
});

describe("login emails", () => {
  test("at most N a day, everyone together and on every site; then nothing is sent and the log says why", async () => {
    let now = Date.parse("2026-12-10T12:00:00Z");
    const sent: string[] = [];
    const errors = mock.method(console, "error", () => {});
    try {
      const { pool } = await testDatabase();
      // prod and dev on one database, each with its own sender
      const prod = withDailyLimit((email) => sent.push(email), 3, databaseLimitStore(pool), () => now);
      const dev = withDailyLimit((email) => sent.push(email), 3, databaseLimitStore(pool), () => now);
      for (let i = 0; i < 5; i++) await (i % 2 ? dev : prod)(`p${i}@example.com`, "12345678");
      assert.deepEqual(sent, ["p0@example.com", "p1@example.com", "p2@example.com"]);
      assert.equal(errors.mock.callCount(), 2, "one warning per site, not one per refused email");
      now += 24 * 3600_000;
      await prod("later@example.com", "12345678");
      assert.equal(sent.at(-1), "later@example.com");
    } finally {
      errors.mock.restore();
    }
  });
});

describe("two sites on one database (prod and dev)", () => {
  test("share the per-email code limit", async () => {
    const hosted = await hostedApp({ trustProxy: true });
    const dev = await secondSite(hosted, { trustProxy: true });
    const sites = [hosted.app, dev];
    for (let i = 0; i < EMAIL_LIMITS.codes.perClient; i++)
      assert.equal((await askCode(sites[i % 2], "bob@example.com", { "x-forwarded-for": `198.51.100.${i}` })).status, 200);
    for (const site of sites) assert.equal((await askCode(site, "bob@example.com", { "x-forwarded-for": "198.51.100.50" })).status, 429);
  });

  test("share the wrong-code pause, and a code from one site works on the other", async () => {
    const hosted = await hostedApp({ trustProxy: true });
    const dev = await secondSite(hosted, { trustProxy: true });
    await quietly(async () => {
      const guesser = { "x-forwarded-for": "198.51.100.1" };
      for (let i = 0; i < EMAIL_LIMITS.wrongCodesPerDay.perClient; i++)
        assert.equal((await sendCode(i % 2 ? dev : hosted.app, "bob@example.com", ZEROS, guesser)).status, 401);
      for (const site of [hosted.app, dev]) assert.equal((await sendCode(site, "bob@example.com", ZEROS, guesser)).status, 429, "paused on both");
    });
    const member = { "x-forwarded-for": "203.0.113.7" };
    assert.equal((await askCode(hosted.app, "bob@example.com", member)).status, 200);
    const res = await sendCode(dev, "bob@example.com", hosted.codes.get("bob@example.com")!, member);
    assert.equal(res.status, 303);
  });

  test("a removed account's unused code stops working, even if the address is added again", async () => {
    const hosted = await hostedApp();
    await askCode(hosted.app, "bob@example.com");
    const oldCode = hosted.codes.get("bob@example.com")!;
    await hosted.accounts.removeUser("bob@example.com");
    await hosted.accounts.addUser("bob@example.com");
    assert.equal((await sendCode(hosted.app, "bob@example.com", oldCode)).status, 401);
    const { rows } = await hosted.pool.query(`SELECT 1 FROM "verification" WHERE identifier LIKE '%bob@example.com'`);
    assert.equal(rows.length, 0);
  });

  test("two sites starting at once on a fresh database set up the account tables once", async () => {
    const { pool } = await testDatabase();
    const open = () => openAccounts({ pool, secret: "test-secret-".padEnd(40, "x"), baseURL: "https://deck.example", deliverCode: () => {} });
    const [a] = await Promise.all([open(), open()]);
    await a.addUser("someone@example.com");
    assert.ok(await a.findUser("someone@example.com"));
  });
});
