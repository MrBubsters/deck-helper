import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { Deck, TOOLS, analysis } from "@deck-helper/core";
import { Agent, apiTools, type AgentEvent } from "../agent.ts";
import { createApp } from "../app.ts";
import { ROLES, ROLE_TARGETS } from "../../src/types.ts";
import { serialQueue } from "../../src/serialQueue.ts";

// ---------- fakes ----------

/** Scryfall that resolves every name (except "Not a card"). */
function fakeScryfall() {
  return mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/cards/collection")) {
      const ids = JSON.parse(String(init?.body)).identifiers as Array<{ name: string }>;
      const data = ids.filter((i) => i.name !== "Not a card").map((i) => ({
        id: i.name, name: i.name, cmc: 1, type_line: "Artifact", oracle_text: "", legalities: { commander: "legal" }, color_identity: [],
        prices: { usd: "1.00" }, image_uris: { art_crop: `art:${i.name}` },
      }));
      return Response.json({ data });
    }
    return new Response("{}", { status: 404 });
  });
}

/** A Claude client stand-in: replays scripted turns as stream events. */
function fakeClaude(turns: Array<Array<Record<string, any>>>, opts: { retrieveError?: Error } = {}) {
  const calls: any[] = [];
  const client = {
    models: { retrieve: async () => { if (opts.retrieveError) throw opts.retrieveError; return { id: "x" }; } },
    beta: {
      messages: {
        stream(params: any) {
          calls.push(structuredClone(params));
          const content = turns[calls.length - 1] ?? [{ type: "text", text: "(no more turns)" }];
          const events: any[] = [];
          for (const b of content) {
            if (b.type === "text") events.push({ type: "content_block_delta", delta: { type: "text_delta", text: b.text } });
            if (b.type === "thinking") events.push({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: b.thinking } });
            if (b.type === "tool_use") events.push({ type: "content_block_start", content_block: { type: "tool_use", name: b.name } });
          }
          const final = {
            model: params.model, content,
            stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
          };
          return { async *[Symbol.asyncIterator]() { yield* events; }, finalMessage: async () => final };
        },
      },
    },
  };
  return { client: client as unknown as Anthropic, calls };
}

/** Response.json() is typed `unknown` under Node's types; these tests poke at plain JSON. */
const j = async (r: Response): Promise<any> => r.json();

async function sse(res: Response): Promise<AgentEvent[]> {
  const text = await res.text();
  return text.split("\n\n").flatMap((chunk) => chunk.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))));
}

// ---------- setup ----------

let restoreFetch: { mock: { restore(): void } };
before(() => {
  const root = mkdtempSync(join(tmpdir(), "dh-web-test-"));
  process.env.DECKHELPER_DECKS_DIR = join(root, "decks");
  process.env.DECKHELPER_CACHE_DIR = join(root, "cache");
  process.env.DECKHELPER_DATABASE_URL = ""; // reads as unset: a URL in a developer's .env never gets test decks
  delete process.env.DECKHELPER_MODEL;
  restoreFetch = fakeScryfall();
});
after(() => restoreFetch.mock.restore());

const json = (method: string, body?: unknown) => ({ method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

// ---------- API ----------

describe("API routes", () => {
  const app = createApp(new Agent(() => fakeClaude([]).client));

  test("create, read, edit a deck (same shapes as before)", async () => {
    let r = await app.request("/api/decks", json("POST", { name: "Web Test", commanders: ["Krenko, Mob Boss"], notes: "go wide" }));
    assert.equal(r.status, 200);
    assert.equal((await j(r)).slug, "web-test");
    r = await app.request("/api/decks/web-test/cards", json("POST", { names: ["Skullclamp", "Not a card"], board: "maybeboard", reason: "draw" }));
    assert.deepEqual(await j(r), { added: ["Skullclamp"], not_found: ["Not a card"], board: "maybeboard", count: 1 });
    r = await app.request("/api/decks/web-test/cards/move", json("POST", { names: ["Skullclamp"] }));
    assert.equal((await j(r)).count, 2);
    r = await app.request("/api/decks/web-test/cards/qty", json("PUT", { name: "Mountain", qty: 3 }));
    assert.equal((await j(r)).count, 5);
    r = await app.request("/api/decks/web-test?cards=true");
    const deck = await j(r);
    assert.deepEqual(deck.boards.mainboard, { Mountain: 3, Skullclamp: 1 });
    assert.equal(deck.cards.Skullclamp.name, "Skullclamp");
    assert.equal(deck.card_count, 5);
    assert.ok(!("remote" in deck));
    r = await app.request("/api/decks");
    assert.deepEqual((await j(r)).decks.map((d: any) => [d.slug, d.cards, d.commander_art]), [["web-test", 5, "art:Krenko, Mob Boss"]]);
    r = await app.request("/api/decks/web-test", json("PATCH", { notes: "go wider", name: "Web Test 2" }));
    assert.deepEqual(await j(r), { slug: "web-test-2", name: "Web Test 2", from: "web-test", notes: "go wider" }); // the slug follows the name
    r = await app.request("/api/decks/web-test-2/text?maybe=false");
    assert.equal(await r.text(), "Commander\n1 Krenko, Mob Boss\n\nDeck\n3 Mountain\n1 Skullclamp\n");
  });

  test("blocks, history, publish routes", async () => {
    await app.request("/api/decks/import-text", json("POST", { text: "1 Sol Ring #Ramp\n1 Mountain\n", name: "Blocks Web", force: true }));
    let r = await app.request("/api/decks/blocks-web/blocks");
    assert.deepEqual((await j(r)).untagged, ["Mountain"]);
    r = await app.request("/api/decks/blocks-web/blocks", json("POST", { name: "Lands", add: ["Mountain"] }));
    assert.equal(r.status, 200);
    r = await app.request(`/api/decks/blocks-web/blocks/${encodeURIComponent("Lands")}`, { method: "DELETE" });
    assert.deepEqual(await j(r), { deleted: "Lands" });
    r = await app.request("/api/decks/blocks-web/blocks/review", json("POST", {}));
    assert.deepEqual(await j(r), { accepted: [], dismissed: [] });
    r = await app.request("/api/decks/blocks-web/history?n=2");
    assert.equal((await j(r)).history.length, 2);
    r = await app.request("/api/decks/blocks-web/publish");
    const plan = await j(r);
    assert.match(plan.bulk_edit_text, /1 Sol Ring/);
    assert.ok("error" in plan.diff);
  });

  test("errors: 404, 400, unknown API route", async () => {
    let r = await app.request("/api/decks/nope");
    assert.equal(r.status, 404);
    assert.equal((await j(r)).error, "not_found");
    r = await app.request("/api/decks/web-test/cards", json("POST", { names: ["X"], board: "commandzone" }));
    assert.equal(r.status, 400);
    r = await app.request("/api/decks/web-test/cards", json("POST", {}));
    assert.deepEqual(await j(r), { error: "bad_request", message: "Missing field 'names'" });
    r = await app.request("/api/decks", { method: "POST", body: "not json" });
    assert.equal(r.status, 400);
    r = await app.request("/api/nothing-here");
    assert.equal(r.status, 404);
  });

  test("serves the built UI with an SPA fallback (or explains how to build it)", async () => {
    const r = await app.request("/deck/anything");
    if (r.status === 200) {
      assert.match(r.headers.get("content-type") ?? "", /text\/html/);
      assert.match(await r.text(), /<div id="root">/);
    } else {
      assert.equal(r.status, 503);
      assert.match(await r.text(), /npm run build/);
    }
    assert.equal((await app.request("/../../package.json")).headers.get("content-type")?.includes("json"), false); // no path escape
  });
});

// ---------- photo scan ----------

describe("photo scan", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";

  test("scan reads names with Claude and checks them on Scryfall", async () => {
    const answer = { cards: [{ name: "Sol Ring", qty: 1, certain: true }, { name: "Mountain", qty: 2, certain: true }, { name: "Mountain", qty: 1, certain: false }, { name: "Not a card", qty: 1, certain: false }], unreadable: 2 };
    const { client, calls } = fakeClaude([[{ type: "text", text: JSON.stringify(answer) }]]);
    const res = await createApp(new Agent(() => client)).request("/api/scan", json("POST", { image: png }));
    assert.equal(res.status, 200);
    const r = await j(res);
    assert.deepEqual(r.cards.map((c: any) => [c.name, c.qty, c.certain]), [["Sol Ring", 1, true], ["Mountain", 3, false]]);
    assert.equal(r.cards[0].card.name, "Sol Ring");
    assert.deepEqual(r.not_found, [{ read_as: "Not a card", qty: 1 }]);
    assert.equal(r.unreadable, 2);
    const content = calls[0].messages[0].content;
    assert.deepEqual(content[0].source, { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" });
    assert.equal(calls[0].output_config.format.type, "json_schema");
    assert.equal(calls[0].tool_choice, undefined);
  });

  test("scan rejects bad input and reports an unreadable answer", async () => {
    const app = createApp(new Agent(() => fakeClaude([[{ type: "text", text: "not json" }]]).client));
    assert.equal((await app.request("/api/scan", json("POST", { image: "hello" }))).status, 400);
    assert.equal((await app.request("/api/scan", json("POST", { image: "data:image/tiff;base64,AAAA" }))).status, 400);
    const res = await app.request("/api/scan", json("POST", { image: png }));
    assert.equal(res.status, 502);
    assert.equal((await j(res)).error, "scan_failed");
  });

  test("a batch of photos sent through the client's queue is read in full, past a failed photo", async () => {
    const ok = (name: string) => [{ type: "text", text: JSON.stringify({ cards: [{ name, qty: 1, certain: true }], unreadable: 0 }) }];
    const turns = [ok("Sol Ring"), [{ type: "text", text: "not json" }], ok("Skullclamp")];
    const send = (app: ReturnType<typeof createApp>) => async (image: string) => app.request("/api/scan", json("POST", { image }));

    // the server still reads one photo per user at a time: three at once without the queue get 429s
    const raw = send(createApp(new Agent(() => fakeClaude(turns).client)));
    const rawStatuses = (await Promise.all([raw(png), raw(png), raw(png)])).map((r) => r.status);
    assert.ok(rawStatuses.includes(429), `expected a 429 without the queue, got ${rawStatuses}`);

    const queued = serialQueue(send(createApp(new Agent(() => fakeClaude(turns).client))));
    const results = await Promise.all([queued(png), queued(png), queued(png)]);
    assert.deepEqual(results.map((r) => r.status), [200, 502, 200]);
    assert.deepEqual((await j(results[0])).cards.map((c: any) => c.name), ["Sol Ring"]);
    assert.deepEqual((await j(results[2])).cards.map((c: any) => c.name), ["Skullclamp"]);
  });

  test("locally, a cover can link an http image (an image server on the LAN)", async () => {
    const app = createApp(new Agent(() => fakeClaude([]).client));
    await app.request("/api/decks", json("POST", { name: "Lan Cover", force: true }));
    const res = await app.request("/api/decks/lan-cover/cover", json("PUT", { url: "http://nas.lan/krenko.png" }));
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual((await j(res)).cover, { url: "http://nas.lan/krenko.png" });
  });

  test("serialQueue: one call at a time, in order; a failure fails only its own call", async () => {
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const q = serialQueue(async (n: number) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 3 - n));
      order.push(n);
      running--;
      if (n === 1) throw new Error("bad photo");
      return n;
    });
    const settled = await Promise.allSettled([q(0), q(1), q(2)]);
    assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "fulfilled"]);
    assert.deepEqual(order, [0, 1, 2]);
    assert.equal(most, 1);
  });

  test("compare endpoint", async () => {
    const app = createApp(new Agent(() => fakeClaude([]).client));
    await app.request("/api/decks", json("POST", { name: "Scan Deck", commanders: ["Krenko, Mob Boss"], force: true }));
    await app.request("/api/decks/scan-deck/cards", json("POST", { names: ["Sol Ring", "Skullclamp"] }));
    const r = await j(await app.request("/api/decks/scan-deck/compare", json("POST", { cards: { "Krenko, Mob Boss": 1, "Sol Ring": 1, "Lightning Bolt": 1 } })));
    assert.deepEqual(r.missing.map((m: any) => m.name), ["Skullclamp"]);
    assert.deepEqual(r.extra.map((m: any) => m.name), ["Lightning Bolt"]);
    assert.equal((await app.request("/api/decks/scan-deck/compare", json("POST", { cards: [] }))).status, 400);
  });
});

// ---------- agent ----------

describe("agent", () => {
  test("tools come from the shared registry; UI constants match core", () => {
    assert.deepEqual(apiTools().map((t) => t.name), TOOLS.map((t) => t.name));
    assert.deepEqual([...ROLES], analysis.ROLES);
    assert.deepEqual(ROLE_TARGETS, analysis.TARGETS);
  });

  test("status: available, and the missing-credentials explanation", async () => {
    assert.equal((await new Agent(() => fakeClaude([]).client).status()).available, true);
    const st = await new Agent(() => fakeClaude([], { retrieveError: new Error("Could not resolve authentication method") }).client).status();
    assert.equal(st.available, false);
    assert.match(st.hint ?? "", /ANTHROPIC_API_KEY/);
  });

  test("full turn over SSE: thinking, tool call, deck change, answer", async () => {
    await Deck.fromText("Commander\n1 Krenko, Mob Boss\n\nDeck\n1 Mountain\n", "Agent Deck").save();
    const { client, calls } = fakeClaude([
      [{ type: "thinking", thinking: "Need draw." }, { type: "tool_use", id: "tu1", name: "add_cards", input: { deck: "agent-deck", names: ["Skullclamp"], board: "maybeboard", reason: "draw" } }],
      [{ type: "text", text: "Added Skullclamp to the maybeboard." }],
    ]);
    const app = createApp(new Agent(() => client));
    const s = await j(await app.request("/api/agent/sessions", json("POST", { deck: "agent-deck" })));
    const res = await app.request(`/api/agent/sessions/${s.id}/messages`, json("POST", { text: "add skullclamp", model: "claude-haiku-5-5" }));
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const events = await sse(res);
    assert.deepEqual(events.map((e) => e.type), ["thinking", "tool_start", "tool_use", "tool_result", "deck_changed", "text", "done"]);
    assert.equal((events[3] as any).ok, true);
    assert.deepEqual((await Deck.load("agent-deck")).boards.maybeboard, { Skullclamp: 1 });
    // request shape: system context, shared tools, Haiku without fallbacks, history passed back
    assert.equal(calls[0].model, "claude-haiku-5-5");
    assert.ok(!("fallbacks" in calls[0]));
    assert.match(calls[0].system[1].text, /deck slug 'agent-deck'/);
    assert.equal(calls[0].tools.length, TOOLS.length);
    assert.deepEqual(calls[1].messages.map((m: any) => m.role), ["user", "assistant", "user"]);
    assert.equal(calls[1].messages[2].content[0].tool_use_id, "tu1");
    const done = events.at(-1) as any;
    assert.deepEqual(done.usage, { input: 20, output: 10, cache_read: 4 });
  });

  test("default model is Sonnet with server-side fallbacks; bad tool input becomes an error result", async () => {
    const { client, calls } = fakeClaude([
      [{ type: "tool_use", id: "tu1", name: "add_cards", input: { deck: "agent-deck", names: "Sol Ring" } }],
      [{ type: "text", text: "Sorry." }],
    ]);
    const agent = new Agent(() => client);
    const s = agent.newSession("agent-deck");
    const events: AgentEvent[] = [];
    for await (const e of agent.chat(s.id, "hi")) events.push(e);
    assert.equal(calls[0].model, "claude-sonnet-5-5");
    assert.equal(calls[0].fallbacks, "default");
    assert.deepEqual(calls[0].betas, ["server-side-fallback-2026-07-01"]);
    const result = events.find((e) => e.type === "tool_result") as any;
    assert.equal(result.ok, false);
    assert.match(result.preview, /arguments\.names must be an array/);
    assert.ok(!events.some((e) => e.type === "deck_changed"));
    assert.equal(calls[1].messages[2].content[0].is_error, true);
  });

  test("renaming the viewed deck: the session follows it and the page is told the new slug", async () => {
    await Deck.fromText("Deck\n1 Mountain\n", "Old Name").save();
    const { client, calls } = fakeClaude([
      [{ type: "tool_use", id: "tu1", name: "rename_deck", input: { deck: "old-name", name: "New Name" } }],
      [{ type: "text", text: "Renamed." }],
      [{ type: "text", text: "Hi." }],
    ]);
    const app = createApp(new Agent(() => client));
    const s = await j(await app.request("/api/agent/sessions", json("POST", { deck: "old-name" })));
    const events = await sse(await app.request(`/api/agent/sessions/${s.id}/messages`, json("POST", { text: "rename it", deck: "old-name" })));
    assert.deepEqual(events.find((e) => e.type === "deck_changed"), { type: "deck_changed", slug: "new-name" });
    assert.equal((await Deck.load("new-name")).name, "New Name");
    await sse(await app.request(`/api/agent/sessions/${s.id}/messages`, json("POST", { text: "hi" })));
    assert.match(calls[2].system[1].text, /deck slug 'new-name': "New Name"/);
    // A rename from the page: the next message carries the new slug.
    await app.request("/api/decks/new-name", json("PATCH", { name: "Third", notes: "plan" }));
    assert.equal((await Deck.load("third")).notes, "plan"); // the rest of the patch followed the move
    const { client: c2, calls: calls2 } = fakeClaude([[{ type: "text", text: "Hi." }]]);
    const app2 = createApp(new Agent(() => c2));
    const s2 = await j(await app2.request("/api/agent/sessions", json("POST", { deck: "new-name" })));
    await sse(await app2.request(`/api/agent/sessions/${s2.id}/messages`, json("POST", { text: "hi", deck: "third" })));
    assert.match(calls2[0].system[1].text, /deck slug 'third'/);
  });

  test("unknown model and unknown session", async () => {
    const agent = new Agent(() => fakeClaude([]).client);
    const s = agent.newSession(null);
    const events: AgentEvent[] = [];
    for await (const e of agent.chat(s.id, "hi", "gpt-nope")) events.push(e);
    assert.deepEqual(events, [{ type: "error", message: "Unknown model 'gpt-nope'" }]);
    const app = createApp(agent);
    assert.equal((await app.request("/api/agent/sessions/nope/messages", json("POST", { text: "hi" }))).status, 404);
  });
});
