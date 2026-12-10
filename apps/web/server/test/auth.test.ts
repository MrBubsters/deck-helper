import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { FileDeckStore, setDefaultStore } from "@deck-helper/core";
import { MAX_BODY_BYTES, createApp } from "../app.ts";
import { LoginLimiter, limitKey, safeNextPath } from "../auth.ts";
import { SESSION_COOKIE, askCode, form, formHeaders, hostedApp, logIn, noClaude, request, sendCode, sessionCookie } from "./hosted.ts";

let restoreFetch: { mock: { restore(): void } };
before(() => {
  const root = mkdtempSync(join(tmpdir(), "dh-auth-test-"));
  process.env.DECKHELPER_DECKS_DIR = join(root, "decks");
  process.env.DECKHELPER_CACHE_DIR = join(root, "cache");
  restoreFetch = mock.method(globalThis, "fetch", async () => new Response("{}", { status: 404 })); // no network
  setDefaultStore(null); // as in hosted mode: deck code outside a signed-in request must fail
});
after(() => {
  restoreFetch.mock.restore();
  setDefaultStore(new FileDeckStore());
});

const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

describe("next path after login", () => {
  test("only paths on this site", () => {
    assert.equal(safeNextPath("/#/deck/kenrith"), "/#/deck/kenrith");
    assert.equal(safeNextPath("/assets/x.js?y=1"), "/assets/x.js?y=1");
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "evil", "/login", "/login/verify", "/a\r\nSet-Cookie: x", undefined, 42, "/".repeat(3000)])
      assert.equal(safeNextPath(bad), "/", String(bad));
  });
});

describe("login limits", () => {
  test("N tries per client, then a wait until the oldest try leaves the window", () => {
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

  test("a successful login clears the client's count and gives back only its own tries", () => {
    const limiter = new LoginLimiter({ perClient: 5, perClientWindowMs: 60_000, overall: 4, overallWindowMs: 60_000 });
    limiter.recordAttempt("attacker");
    limiter.recordAttempt("attacker");
    for (let i = 0; i < 10; i++) {
      limiter.recordAttempt("owner");
      limiter.recordAttempt("owner");
      limiter.recordSuccess("owner", 2);
    }
    assert.equal(limiter.retryAfter("someone"), 0, "the owner's logins don't use up the overall budget");
    limiter.recordAttempt("owner");
    limiter.recordSuccess("owner", 5); // claims more tries than it made: only its own one comes back
    limiter.recordAttempt("x");
    limiter.recordAttempt("y");
    assert.ok(limiter.retryAfter("someone") > 0, "the attacker's two tries still count");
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
    const guess = await sendCode(app, "mallory@example.com", "123456");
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
    for (const attribute of [`${SESSION_COOKIE}=`, "HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(cookie.includes(attribute), `${attribute} in ${cookie}`);
    assert.ok(!/Domain=/i.test(cookie));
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

  test("an expired code is refused, and codes are stored hashed", async () => {
    const { app, codes, db } = await hostedApp();
    await askCode(app, "bob@example.com");
    const code = codes.get("bob@example.com")!;
    const stored = db.prepare("SELECT value FROM verification").all() as { value: string }[];
    assert.ok(stored.length && stored.every((row) => !row.value.includes(code)), "the database never holds the code itself");
    db.prepare("UPDATE verification SET expiresAt = ?").run(new Date(Date.now() - 1000).toISOString());
    assert.equal((await sendCode(app, "bob@example.com", code)).status, 401);
  });

  test("a session opens the API; logout closes it", async () => {
    const hosted = await hostedApp();
    const { app } = hosted;
    const cookie = await logIn(hosted, "bob@example.com");
    assert.deepEqual(await (await app.request(request("/api/session", { cookie }))).json(), { auth: true, user: { email: "bob@example.com", role: "member" } });
    assert.equal((await app.request(request("/api/decks", { cookie }))).status, 200);
    const created = await app.request(request("/api/decks", { method: "POST", cookie, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Auth Test" }) }));
    assert.equal(created.status, 200, await created.clone().text());

    const logout = await app.request(request("/logout", { method: "POST", cookie }));
    assert.equal(logout.status, 303);
    assert.equal((await app.request(request("/api/decks", { cookie }))).status, 401);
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
    for (let i = 0; i < 9; i++) await sendCode(app, "alice@example.com", "000000");
    const res = await sendCode(app, "bob@example.com", code);
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    assert.equal(sessionCookie(res), undefined);
  });

  test("behind a proxy, limits follow the address the proxy saw, not one the client wrote", async () => {
    const hosted = await hostedApp({ trustProxy: true });
    const from = (forwarded: string) => ({ "x-forwarded-for": forwarded });
    // the attacker rotates a fake first entry; the proxy appends the real address last
    for (let i = 0; i < 10; i++) await sendCode(hosted.app, "bob@example.com", "000000", from(`10.0.0.${i}, 203.0.113.9`));
    assert.equal((await sendCode(hosted.app, "bob@example.com", "000000", from("10.0.0.99, 203.0.113.9"))).status, 429);
    await logIn(hosted, "alice@example.com", from("198.51.100.7")); // someone else is unaffected
  });

  test("rotating addresses inside one IPv6 /64 doesn't reset the limit", async () => {
    const { app } = await hostedApp({ trustProxy: true });
    for (let i = 1; i <= 10; i++) await sendCode(app, "bob@example.com", "000000", { "x-forwarded-for": `2001:db8:5:6::${i}` });
    assert.equal((await sendCode(app, "bob@example.com", "000000", { "x-forwarded-for": "2001:db8:5:6::99" })).status, 429);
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
    assert.deepEqual(await (await app.request(request("/api/session"))).json(), { auth: false, user: null });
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
