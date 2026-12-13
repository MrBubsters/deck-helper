#!/usr/bin/env node
/**
 * dh-mcp: run the deck-helper MCP server.
 *
 *   dh-mcp                         stdio (Claude Desktop, Claude Code, Cursor, ...)
 *   dh-mcp --http [--port 8765]    streamable HTTP at http://127.0.0.1:8765/mcp (stateless)
 *
 * Decks, cache and config resolve like the rest of deck-helper (DECKHELPER_DECKS_DIR etc.; `dh paths`).
 */

import { createServer as createHttpServer } from "node:http";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { DeckStoreUnavailable, deckStore } from "@deck-helper/core";
import { createServer } from "./server.ts";

const { values } = parseArgs({
  options: {
    http: { type: "boolean", default: false },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8765" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log("usage: dh-mcp [--http] [--host 127.0.0.1] [--port 8765]");
  process.exit(0);
}

// Open the deck store before serving: a database that has accounts needs DECKHELPER_OWNER, and an MCP client should
// see the server fail to start with the reason, not a healthy server whose deck tools all fail.
try {
  await deckStore();
} catch (e) {
  if (!(e instanceof DeckStoreUnavailable)) throw e;
  console.error(`dh-mcp: ${e.message}`);
  process.exit(1);
}

if (!values.http) {
  await createServer().connect(new StdioServerTransport());
} else {
  const port = Number(values.port);
  const http = createHttpServer(async (req, res) => {
    if (!req.url?.startsWith("/mcp")) {
      res.writeHead(404).end("Not found. The MCP endpoint is /mcp.");
      return;
    }
    // Stateless: a fresh server + transport per request (tools don't need session state).
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500).end("internal error");
    }
  });
  http.listen(port, values.host, () => console.error(`deck-helper MCP (streamable HTTP) on http://${values.host}:${port}/mcp`));
}
