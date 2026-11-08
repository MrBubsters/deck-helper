#!/usr/bin/env node
/**
 * dh-web: run the deck-helper web app locally.
 *
 *   dh-web [--host 127.0.0.1] [--port 8787] [--no-browser]
 *
 * Serves the built UI (apps/web/dist) and the API. For UI development run `npm run dev` (Vite on :5173,
 * proxying /api here) alongside `npm run dev:server`.
 * --host 0.0.0.0 makes it reachable from other devices on your network (no login: only on trusted networks).
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { DIST, createApp } from "./app.ts";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
    "no-browser": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log("usage: dh-web [--host 127.0.0.1] [--port 8787] [--no-browser]");
  process.exit(0);
}

const port = Number(values.port);
const shown = values.host === "0.0.0.0" ? "localhost" : values.host;
const url = `http://${shown}:${port}/`;

serve({ fetch: createApp().fetch, hostname: values.host, port }, () => {
  console.log(`deck-helper web: ${url}`);
  if (!existsSync(join(DIST, "index.html"))) console.log("  (UI not built yet: run `npm run build` in the repo root)");
  if (!values["no-browser"] && existsSync(join(DIST, "index.html"))) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
});
