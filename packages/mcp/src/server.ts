/**
 * deck-helper MCP server: publishes the shared tool registry from @deck-helper/core.
 *
 * Every tool comes straight from `TOOLS` (name, title, description, JSON Schema), so this server and the
 * in-app agent always offer the same tools. Tool failures (unknown deck, bad arguments, an upstream HTTP
 * error) come back as tool results with isError=true so the model can read them and recover.
 *
 * Resources: each deck as plain text at deck://<slug>.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Deck, DeckNotFound, INSTRUCTIONS, TOOLS, callTool } from "@deck-helper/core";

export const NAME = "deck-helper";
export const VERSION = "0.3.0";

export function createServer(): Server {
  const server = new Server(
    { name: NAME, title: "Deck Helper", version: VERSION },
    { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema as { type: "object"; [k: string]: unknown },
      annotations: {
        title: t.title,
        readOnlyHint: !t.mutates,
        destructiveHint: false, // edits are logged and reversible; nothing deletes a deck except the UI
        openWorldHint: t.network,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const res = await callTool(req.params.name, req.params.arguments ?? {});
    return {
      content: [{ type: "text" as const, text: JSON.stringify(res.data, null, 2) }],
      ...(res.ok && res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? { structuredContent: res.data as Record<string, unknown> }
        : {}),
      isError: !res.ok,
    };
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: (await Deck.listAll()).map((d) => ({
      uri: `deck://${d.slug}`,
      name: d.slug,
      title: d.name,
      description: `${d.name}: ${d.commanders.join(" / ") || "no commander"}, ${d.cards} cards`,
      mimeType: "text/plain",
    })),
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [{ uriTemplate: "deck://{slug}", name: "deck", title: "A deck as text", description: "A deck as plain text (Moxfield/Arena format)", mimeType: "text/plain" }],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const m = /^deck:\/\/([^/?#]+)$/.exec(req.params.uri);
    if (!m) throw new Error(`Unknown resource ${req.params.uri}`);
    try {
      const text = (await Deck.load(decodeURIComponent(m[1]))).toText();
      return { contents: [{ uri: req.params.uri, mimeType: "text/plain", text }] };
    } catch (e) {
      if (e instanceof DeckNotFound) throw new Error(e.message);
      throw e;
    }
  });

  return server;
}
