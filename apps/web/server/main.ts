#!/usr/bin/env node
/**
 * dh-web: run the deck-helper web app.
 *
 *   dh-web [--host 127.0.0.1] [--port 8787] [--no-browser] [--require-auth] [--trust-proxy] [--no-auth]
 *   dh-web --hash-password
 *
 * Serves the built UI (apps/web/dist) and the API. For UI development run `npm run dev` (Vite on :5173,
 * proxying /api here) alongside `npm run dev:server`.
 *
 * Login: set DECKHELPER_PASSWORD_HASH (from `dh-web --hash-password`) and every page and API call needs a login.
 * Without it the server refuses any host but loopback, unless --no-auth says you really mean it (a trusted LAN).
 * A public server runs behind an HTTPS reverse proxy with --require-auth --trust-proxy; see docs/DEPLOYMENT.md.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { DIST, createApp } from "./app.ts";
import { Agent } from "./agent.ts";
import { MIN_PASSWORD_LENGTH, hashPassword, parsePasswordHash, type AuthOptions } from "./auth.ts";

const USAGE = `usage: dh-web [--host 127.0.0.1] [--port 8787] [--no-browser] [--require-auth] [--trust-proxy] [--no-auth]
       dh-web --hash-password

  --require-auth   refuse to start unless DECKHELPER_PASSWORD_HASH is set (use on every public server)
  --trust-proxy    take the client address from X-Forwarded-For for login limits (only behind a reverse proxy
                   that is the sole way to reach this server)
  --no-auth        allow a non-loopback --host without a login (trusted home network only)
  --hash-password  read a password and print the DECKHELPER_PASSWORD_HASH value for it`;

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
    "no-browser": { type: "boolean", default: false },
    "require-auth": { type: "boolean", default: false },
    "trust-proxy": { type: "boolean", default: false },
    "no-auth": { type: "boolean", default: false },
    "hash-password": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

function fail(message: string): never {
  console.error(`dh-web: ${message}`);
  process.exit(1);
}

/** Asks on the terminal without echoing what is typed. */
function promptHidden(question: string): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) process.stderr.write(chunk, encoding);
      callback();
    },
  });
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    prompt.question(question, (answer) => {
      prompt.close();
      process.stderr.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}

async function readPassword(): Promise<string> {
  if (process.stdin.isTTY) {
    const first = await promptHidden("New password: ");
    const second = await promptHidden("Repeat it: ");
    if (first !== second) fail("the passwords don't match");
    return first;
  }
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text.replace(/\r?\n$/, ""); // `echo` and here-strings add one newline
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

if (values["hash-password"]) {
  const password = await readPassword();
  if (password.length < MIN_PASSWORD_LENGTH) fail(`use at least ${MIN_PASSWORD_LENGTH} characters (a generated one is best)`);
  console.log(await hashPassword(password));
  process.exit(0);
}

function loadAuth(): AuthOptions | undefined {
  const hash = process.env.DECKHELPER_PASSWORD_HASH?.trim();
  if (!hash) return undefined;
  const days = process.env.DECKHELPER_SESSION_DAYS?.trim();
  const sessionDays = days ? Number(days) : 14;
  if (!(sessionDays > 0 && sessionDays <= 365)) fail("DECKHELPER_SESSION_DAYS must be a number of days from 1 to 365");
  const sessionsFile = process.env.DECKHELPER_SESSIONS_FILE?.trim() || undefined;
  if (sessionsFile) {
    try {
      accessSync(dirname(sessionsFile), constants.W_OK);
    } catch {
      fail(`DECKHELPER_SESSIONS_FILE: can't write to ${dirname(sessionsFile)}`);
    }
  }
  try {
    return { passwordHash: parsePasswordHash(hash), trustProxy: values["trust-proxy"], sessionDays, sessionsFile };
  } catch (error) {
    fail((error as Error).message);
  }
}

const isLoopback = (host: string) => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);

const auth = loadAuth();
if (values["require-auth"] && !auth) fail("--require-auth is set but DECKHELPER_PASSWORD_HASH is not. Make one with `dh-web --hash-password`.");
if (!auth && !isLoopback(values.host) && !values["no-auth"])
  fail(`--host ${values.host} would let anyone on the network edit your decks without a login. Set DECKHELPER_PASSWORD_HASH, ` +
    "or add --no-auth if this is a trusted home network.");

const port = Number(values.port);
const shown = values.host === "0.0.0.0" ? "localhost" : values.host;
const url = `http://${shown}:${port}/`;

serve({ fetch: createApp(new Agent(), { auth }).fetch, hostname: values.host, port }, () => {
  console.log(`deck-helper web: ${url}`);
  console.log(auth ? `  login: required${values["trust-proxy"] ? " (client address from X-Forwarded-For)" : ""}` : "  login: off (no DECKHELPER_PASSWORD_HASH)");
  if (auth) console.log(`  sessions: ${auth.sessionsFile ? `kept in ${auth.sessionsFile}` : "in memory (a restart logs you out)"}`);
  if (auth && !values["trust-proxy"] && !isLoopback(values.host))
    console.log("  warning: the login cookie is HTTPS-only, so browsers won't log in over plain http:// on the network. Serve it through an HTTPS proxy.");
  if (!existsSync(join(DIST, "index.html"))) console.log("  (UI not built yet: run `npm run build` in the repo root)");
  if (!values["no-browser"] && existsSync(join(DIST, "index.html"))) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
});
