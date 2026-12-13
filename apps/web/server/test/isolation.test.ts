/**
 * One user can never read or change another user's decks, through any API route or any agent tool.
 *
 * The route list comes from the app itself and the tool list from the registry, so a route or tool added later is
 * checked automatically. Each check has a positive control: the same request made by the deck's owner works,
 * so a 404 for the other user means "not yours", not "malformed request".
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { Deck, TOOLS, callTool, setDefaultStore, withStore, type DeckStore } from "@deck-helper/core";
import type { JsonSchema } from "../../../../packages/core/src/schema.ts";
import { Agent } from "../agent.ts";
import { hostedApp, logIn, request, type Hosted } from "./hosted.ts";

const SECRET = "SECRET-MARKER-7f3a";
const SLUG = "secret-plan";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

let restoreFetch: { mock: { restore(): void } };
before(() => {
  const root = mkdtempSync(join(tmpdir(), "dh-isolation-test-"));
  process.env.DECKHELPER_DECKS_DIR = join(root, "decks");
  process.env.DECKHELPER_CACHE_DIR = join(root, "cache");
  process.env.DECKHELPER_DATABASE_URL = ""; // never a developer's real database
  restoreFetch = mock.method(globalThis, "fetch", async () => new Response("{}", { status: 404 })); // no network
  setDefaultStore(null); // as in hosted mode
});
after(() => {
  restoreFetch.mock.restore();
  setDefaultStore(undefined);
});

/** An agent that can open chats (its status check passes) but never reaches Claude. */
const offlineAgent = () =>
  new Agent(() => ({
    models: { retrieve: async () => ({}) },
    beta: { messages: { stream: () => { throw new Error("no Claude in tests"); } } },
  }) as unknown as Anthropic);

/** Alice's deck, with everything a route could read or change: notes, cards, a block, an upload cover. */
async function seed(store: DeckStore): Promise<void> {
  await store.put(SLUG, new Deck({
    name: "Secret Plan",
    notes: SECRET,
    commanders: ["Krenko, Mob Boss"],
    boards: { mainboard: { "Sol Ring": 1, "Goblin Lackey": 1 }, maybeboard: { "Lightning Bolt": 1 } },
    blocks: [{ name: "Ramp", purpose: SECRET, cards: ["Sol Ring"], suggested: false }],
    cover: { upload: `${SLUG}-abcd.png` },
  }).toJSON(), { overwrite: true });
  await store.putCover(`${SLUG}-abcd.png`, PNG, "image/png");
}

/** Everything of the store's a request could change (not the version: an unchanged rewrite may bump it). */
async function snapshot(store: DeckStore) {
  return {
    list: await store.slugs(), covers: await store.covers(),
    deck: JSON.stringify((await store.get(SLUG))?.data), cover: await store.getCover(`${SLUG}-abcd.png`),
  };
}

/** A request body that the route would accept, so only ownership can stop it. */
function bodyFor(method: string, path: string): { body?: string | Uint8Array<ArrayBuffer>; headers: Record<string, string> } {
  if (method === "GET" || method === "HEAD") return { headers: {} };
  if (path.endsWith("/cover/upload")) return { body: PNG, headers: { "content-type": "image/png" } };
  const json = (value: unknown) => ({ body: JSON.stringify(value), headers: { "content-type": "application/json" } });
  if (path.endsWith("/compare")) return json({ cards: { "Sol Ring": 1 } });
  if (path.endsWith("/cards/qty")) return json({ name: "Sol Ring", qty: 2 });
  if (path.endsWith("/cards/move")) return json({ names: ["Lightning Bolt"], src: "maybeboard", dst: "mainboard", reason: "r" });
  if (path.endsWith("/cards/remove")) return json({ names: ["Sol Ring"], reason: "r" });
  if (path.endsWith("/blocks")) return json({ name: "Ramp", purpose: "taken", add: ["Lightning Bolt"] });
  if (path.endsWith("/blocks/review")) return json({ accept: [] });
  if (path.endsWith("/messages")) return json({ text: "show me the deck" });
  if (path.endsWith("/link")) return json({ url: "https://archidekt.com/decks/1/x" });
  if (path.endsWith("/manabase-settings")) return json({});
  if (path.endsWith("/cover")) return json({});
  return json({ name: "Ramp", names: ["Sol Ring"], notes: "taken", reason: "r", purpose: "taken" });
}

/** Every /api route the app registers, with a deck, block or chat in its path. */
function ownedRoutes(hosted: Hosted): { method: string; path: string }[] {
  const seen = new Set<string>();
  return hosted.app.routes
    .filter((route) => route.method !== "ALL" && route.path.startsWith("/api/") && /:(slug|sid|name)/.test(route.path))
    .filter((route) => !seen.has(`${route.method} ${route.path}`) && seen.add(`${route.method} ${route.path}`))
    .map(({ method, path }) => ({ method, path }));
}

const fill = (path: string, slug: string, sid: string) => path.replace(":slug", slug).replace(":sid", sid).replace(":name", "Ramp");

async function call(hosted: Hosted, cookie: string, method: string, path: string, slug: string, sid: string) {
  const { body, headers } = bodyFor(method, path);
  const res = await hosted.app.request(request(fill(path, slug, sid), { method, cookie, body, headers }));
  return { status: res.status, text: await res.text() };
}

describe("isolation between users: API routes", () => {
  test("every route with a deck, block or chat in its path is 'not found' for anyone but the owner", async () => {
    const victim = await hostedApp({}, offlineAgent());
    const alice = await logIn(victim, "alice@example.com");
    const bob = await logIn(victim, "bob@example.com");
    const aliceStore = await victim.storeOf("alice@example.com");
    await seed(aliceStore);
    const sid =((await (await victim.app.request(request("/api/agent/sessions", { method: "POST", cookie: alice, headers: { "content-type": "application/json" }, body: JSON.stringify({ deck: SLUG }) }))).json()) as { id: string }).id;
    assert.ok(sid, "alice opened a chat");
    const before = await snapshot(aliceStore);
    const routes = ownedRoutes(victim);
    assert.ok(routes.length >= 25, `expected the app's deck routes, found ${routes.length}`);

    for (const { method, path } of routes)
      for (const slug of [SLUG, "secret"]) {
        const { status, text } = await call(victim, bob, method, path, slug, sid);
        assert.equal(status, 404, `${method} ${fill(path, slug, sid)} as bob: ${status} ${text.slice(0, 200)}`);
        // the deck (or chat) itself must be what's missing, not some other thing in the request
        assert.match(text, path.includes(":sid") ? /No agent session/ : /No deck|No uploaded cover/, `${method} ${path}: ${text.slice(0, 200)}`);
        assert.ok(!text.includes(SECRET), `${method} ${path} leaked alice's data`);
      }
    assert.deepEqual(await snapshot(aliceStore), before, "nothing of alice's changed");
    const bobStore = await victim.storeOf("bob@example.com");
    assert.deepEqual([await bobStore.slugs(), await bobStore.covers()], [[], []], "nothing was copied into bob's decks");

    // positive control: the same requests from alice reach her deck (a fresh copy before each one)
    const control = await hostedApp({}, offlineAgent());
    const owner = await logIn(control, "alice@example.com");
    const ownerStore = await control.storeOf("alice@example.com");
    const ownerSid = ((await (await control.app.request(request("/api/agent/sessions", { method: "POST", cookie: owner, headers: { "content-type": "application/json" }, body: "{}" }))).json()) as { id: string }).id;
    const missed: string[] = [];
    for (const { method, path } of routes) {
      await seed(ownerStore);
      const { status, text } = await call(control, owner, method, path, SLUG, ownerSid);
      if (status === 404) missed.push(`${method} ${path}: ${text.slice(0, 120)}`);
    }
    // a 404 for the owner too would make the check above prove nothing for that route
    assert.deepEqual(missed, [], "routes that 404 for the deck's owner too");
  });

  test("lists and searches show only your own decks", async () => {
    const hosted = await hostedApp();
    await seed(await hosted.storeOf("alice@example.com"));
    const bob = await logIn(hosted, "bob@example.com");
    for (const path of ["/api/decks", "/api/session", "/api/config"]) {
      const text = await (await hosted.app.request(request(path, { cookie: bob }))).text();
      assert.ok(!text.includes(SLUG) && !text.includes(SECRET), `${path}: ${text.slice(0, 200)}`);
    }
    const recommend = await hosted.app.request(request("/api/recommend", { method: "POST", cookie: bob, headers: { "content-type": "application/json" }, body: JSON.stringify({ deck: SLUG }) }));
    assert.equal(recommend.status, 404);
  });

  test("making a deck with the same name gives you your own, and leaves theirs alone", async () => {
    const hosted = await hostedApp();
    const aliceStore = await hosted.storeOf("alice@example.com");
    await seed(aliceStore);
    const before = await snapshot(aliceStore);
    const bob = await logIn(hosted, "bob@example.com");
    const json = { "content-type": "application/json" };
    for (const [path, body] of [
      ["/api/decks", { name: "Secret Plan" }],
      ["/api/decks", { name: "Secret Plan", force: true }],
      ["/api/decks/import-text", { name: "Secret Plan", text: "Deck\n1 Mountain\n", force: true }],
    ] as const) {
      const res = await hosted.app.request(request(path, { method: "POST", cookie: bob, headers: json, body: JSON.stringify(body) }));
      assert.ok(res.status < 500, `${path}: ${res.status}`);
    }
    assert.deepEqual(await snapshot(aliceStore), before);
    assert.ok((await (await hosted.storeOf("bob@example.com")).slugs()).length >= 1);
  });
});

// ---------------- agent tools ----------------

function sample(schema: JsonSchema, key = ""): unknown {
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case "string":
      return key === "url" ? "https://archidekt.com/decks/1/x" : key === "format" ? "commander" : key === "name" ? "Ramp" : "Sol Ring";
    case "integer":
    case "number":
      return Math.max(1, schema.minimum ?? 1);
    case "boolean":
      return false;
    case "array":
      return schema.items ? [sample(schema.items, key)] : [];
    case "object": {
      const out: Record<string, unknown> = {};
      for (const name of schema.required ?? []) out[name] = sample(schema.properties?.[name] ?? {}, name);
      return out;
    }
    default:
      return "x";
  }
}

describe("isolation between users: agent tools", () => {
  test("every tool that takes a deck says 'not found' for someone else's, and changes nothing", async () => {
    const hosted = await hostedApp();
    const aliceStore = await hosted.storeOf("alice@example.com");
    const bobStore = await hosted.storeOf("bob@example.com");
    await seed(aliceStore);
    const before = await snapshot(aliceStore);
    const deckTools = TOOLS.filter((tool) => "deck" in (tool.inputSchema.properties ?? {}));
    assert.ok(deckTools.length >= 25, `found ${deckTools.length} deck tools`);

    for (const tool of deckTools)
      for (const slug of [SLUG, "secret"]) {
        const args = { ...(sample(tool.inputSchema) as object), deck: slug };
        const result = await withStore(bobStore, () => callTool(tool.name, args));
        assert.equal(result.ok, false, `${tool.name} as bob succeeded: ${JSON.stringify(result.data).slice(0, 200)}`);
        assert.equal((result.data as { error: string }).error, "not_found", `${tool.name}: ${JSON.stringify(result.data).slice(0, 200)}`);
        assert.match((result.data as { message: string }).message, /No deck/, tool.name);
        assert.ok(!JSON.stringify(result.data).includes(SECRET));
      }
    assert.deepEqual(await snapshot(aliceStore), before);
    assert.deepEqual([await bobStore.slugs(), await bobStore.covers()], [[], []]);

    // positive control: alice's own calls reach the deck
    const missed: string[] = [];
    for (const tool of deckTools) {
      await seed(aliceStore);
      const result = await withStore(aliceStore, () => callTool(tool.name, { ...(sample(tool.inputSchema) as object), deck: SLUG }));
      if (!result.ok && (result.data as { error: string }).error === "not_found") missed.push(`${tool.name}: ${JSON.stringify(result.data).slice(0, 120)}`);
    }
    assert.deepEqual(missed, [], "tools that say not found for the deck's owner too");
  });

  test("tools without a deck see only your own decks", async () => {
    const hosted = await hostedApp();
    await seed(await hosted.storeOf("alice@example.com"));
    const bobStore = await hosted.storeOf("bob@example.com");
    const result = await withStore(bobStore, () => callTool("list_decks", {}));
    assert.ok(result.ok);
    assert.ok(!JSON.stringify(result.data).includes(SLUG));
  });
});

describe("isolation between users: agent chats", () => {
  test("someone else's chat is not found, and its history can't be continued", async () => {
    const hosted = await hostedApp({}, offlineAgent());
    const alice = await logIn(hosted, "alice@example.com");
    const bob = await logIn(hosted, "bob@example.com");
    const json = { "content-type": "application/json" };
    const open = async (cookie: string) =>
      ((await (await hosted.app.request(request("/api/agent/sessions", { method: "POST", cookie, headers: json, body: "{}" }))).json()) as { id: string }).id;
    const aliceChat = await open(alice);
    const bobChat = await open(bob);
    assert.notEqual(aliceChat, bobChat);
    assert.match(aliceChat, /^[0-9a-f]{32}$/, "chat ids are long and random");
    const res = await hosted.app.request(request(`/api/agent/sessions/${aliceChat}/messages`, { method: "POST", cookie: bob, headers: json, body: JSON.stringify({ text: "hi" }) }));
    assert.equal(res.status, 404);
  });
});
