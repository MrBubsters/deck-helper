import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Deck, TOOLS } from "@deck-helper/core";
import { createServer } from "../src/server.ts";

const MAIN = join(import.meta.dirname, "../src/main.ts");

function tempDirs() {
  const root = mkdtempSync(join(tmpdir(), "dh-mcp-test-"));
  // "" reads as unset and keeps a DECKHELPER_DATABASE_URL from a developer's .env out of the tests
  return { DECKHELPER_DECKS_DIR: join(root, "decks"), DECKHELPER_CACHE_DIR: join(root, "cache"), DECKHELPER_DATABASE_URL: "" };
}

/** A sample deck written straight to the store (no network needed). */
async function seed(dirs: Record<string, string>) {
  Object.assign(process.env, dirs);
  const d = Deck.fromText("Commander\n1 Krenko, Mob Boss #Engine\n\nDeck\n1 Skullclamp #Draw\n12 Mountain\n", "Krenko Goblins");
  d.notes = "Go wide.";
  await d.save();
}

const text = (r: any) => JSON.parse(r.content[0].text);

describe("in-process (in-memory transport)", () => {
  let client: Client;
  before(async () => {
    await seed(tempDirs());
    // fake Scryfall: every name resolves
    mock.method(globalThis, "fetch", async (_u: unknown, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : { identifiers: [] };
      const data = body.identifiers.map((i: { name: string }) => ({ id: i.name, name: i.name, type_line: "Artifact", oracle_text: "", legalities: { commander: "legal" }, color_identity: [] }));
      return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "test", version: "1" });
    await client.connect(b);
  });
  after(async () => {
    await client.close();
    mock.restoreAll();
  });

  test("handshake: name, version, instructions", () => {
    assert.equal(client.getServerVersion()?.name, "deck-helper");
    assert.match(client.getInstructions() ?? "", /Commander \(EDH\) deckbuilding engine/);
  });

  test("lists the shared registry with schemas and hints", async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
    const add = tools.find((t) => t.name === "add_cards")!;
    assert.deepEqual(add.inputSchema.required, ["deck", "names"]);
    assert.equal(add.annotations?.readOnlyHint, false);
    assert.equal(tools.find((t) => t.name === "get_blocks")!.annotations?.readOnlyHint, true);
  });

  test("calls tools and returns structured content", async () => {
    const r: any = await client.callTool({ name: "add_cards", arguments: { deck: "krenko-goblins", names: ["Goblin Lackey"], board: "maybeboard", reason: "test" } });
    assert.equal(r.isError, false);
    assert.deepEqual(r.structuredContent.added, ["Goblin Lackey"]);
    const blocks = text(await client.callTool({ name: "get_blocks", arguments: { deck: "krenko" } }));
    assert.deepEqual(blocks.blocks.map((b: any) => b.name), ["Engine", "Draw"]);
    assert.deepEqual(blocks.untagged, ["Mountain"]);
  });

  test("errors come back as tool results the model can read", async () => {
    const missing: any = await client.callTool({ name: "get_deck", arguments: { deck: "nope" } });
    assert.equal(missing.isError, true);
    assert.equal(text(missing).error, "not_found");
    const bad: any = await client.callTool({ name: "add_cards", arguments: { deck: "krenko-goblins", names: "Sol Ring" } });
    assert.equal(bad.isError, true);
    assert.match(text(bad).message, /arguments\.names must be an array/);
  });

  test("decks as resources", async () => {
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((r) => r.uri), ["deck://krenko-goblins"]);
    const { resourceTemplates } = await client.listResourceTemplates();
    assert.equal(resourceTemplates[0].uriTemplate, "deck://{slug}");
    const r: any = await client.readResource({ uri: "deck://krenko-goblins" });
    assert.match(r.contents[0].text, /^Commander\n1 Krenko, Mob Boss\n\nDeck\n12 Mountain\n1 Skullclamp\n\nMaybeboard\n1 Goblin Lackey\n$/);
    await assert.rejects(() => client.readResource({ uri: "deck://nope" }), /No deck 'nope'/);
  });
});

describe("dh-mcp as a real process", () => {
  test("stdio: the way Claude Desktop / Claude Code launch it", async () => {
    const dirs = tempDirs();
    await seed(dirs);
    const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], env: { ...(process.env as Record<string, string>), ...dirs }, stderr: "pipe" });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    try {
      assert.equal((await client.listTools()).tools.length, TOOLS.length);
      const r: any = await client.callTool({ name: "set_notes", arguments: { deck: "krenko-goblins", text: "Impact Tremors wins.", append: true } });
      assert.equal(r.structuredContent.notes, "Go wide.\nImpact Tremors wins.");
      const list: any = await client.callTool({ name: "deck_text", arguments: { deck: "krenko-goblins", tags: true } });
      assert.match(text(list).text, /1 Skullclamp #Draw/);
    } finally {
      await client.close();
    }
    Object.assign(process.env, dirs);
    assert.equal((await Deck.load("krenko-goblins")).notes, "Go wide.\nImpact Tremors wins."); // written to the same store
  });

  test("streamable HTTP", async () => {
    const dirs = tempDirs();
    await seed(dirs);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [MAIN, "--http", "--port", String(port)], { env: { ...process.env, ...dirs }, stdio: ["ignore", "ignore", "pipe"] });
    try {
      await new Promise<void>((resolve, reject) => {
        proc.stderr.on("data", (b) => String(b).includes("streamable HTTP") && resolve());
        proc.on("exit", (c) => reject(new Error(`dh-mcp exited ${c}`)));
      });
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const r: any = await client.callTool({ name: "list_decks", arguments: {} });
      // list_decks looks up commander art; offline that just leaves it empty
      assert.deepEqual(r.structuredContent.decks.map((d: any) => [d.slug, d.cards]), [["krenko-goblins", 14]]);
      await client.close();
    } finally {
      proc.kill();
    }
  });
});
