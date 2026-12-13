#!/usr/bin/env node
/**
 * dh-web: run the deck-helper web app, or administer a hosted one.
 *
 *   dh-web [--host 127.0.0.1] [--port 8787] [--no-browser] [--require-auth] [--trust-proxy] [--no-auth]
 *   dh-web users|usage|import-decks|export-decks|backup ...   (see admin.ts)
 *
 * Serves the built UI (apps/web/dist) and the API. For UI development run `npm run dev` (Vite on :5173,
 * proxying /api here) alongside `npm run dev:server`.
 *
 * Two modes:
 * - **Local** (no DECKHELPER_AUTH_SECRET): no login. Decks are JSON files, or the shared database when
 *   DECKHELPER_DATABASE_URL is set (then, once it has accounts, DECKHELPER_OWNER says whose decks). The server
 *   refuses any host but loopback, unless --no-auth says you really mean it (a trusted LAN).
 * - **Hosted** (DECKHELPER_DATABASE_URL and DECKHELPER_AUTH_SECRET set): invite-only accounts with emailed login
 *   codes. Accounts, sessions, agent usage and each user's decks are in the PostgreSQL database, which several sites
 *   (prod and dev) can share. A public server runs it behind an HTTPS reverse proxy with --require-auth
 *   --trust-proxy; see docs/DEPLOYMENT.md.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { DeckStoreUnavailable, deckStore, redactUrl, setDefaultStore } from "@deck-helper/core";
import { PostgresStore, createPool, migrateDecks } from "@deck-helper/store-postgres";
import { openAccounts } from "./accounts.ts";
import { ADMIN_COMMANDS, ADMIN_USAGE, runAdmin } from "./admin.ts";
import { Agent } from "./agent.ts";
import { DIST, createApp } from "./app.ts";
import { DEFAULT_WRONG_CODES_PER_HOUR, type AuthOptions } from "./auth.ts";
import { databaseLimitStore, type LimitStore } from "./limits.ts";
import { DEFAULT_DAILY_EMAILS, consoleSender, resendSender, withDailyLimit, type CodeSender } from "./mail.ts";
import { migrateUsageTable, recordUsage } from "./usage.ts";

const USAGE = `usage: dh-web [--host 127.0.0.1] [--port 8787] [--no-browser] [--require-auth] [--trust-proxy] [--no-auth]
              [--allowed-host <name> ...]

  --require-auth   refuse to start unless accounts are fully set up (use on every public server)
  --trust-proxy    take the client address from X-Forwarded-For for login limits (only behind a reverse proxy
                   that is the sole way to reach this server)
  --no-auth        allow a non-loopback --host without accounts (trusted home network only)
  --allowed-host   a host name the server may be reached by, e.g. mypc.local (repeatable). Loopback names, IP
                   addresses and DECKHELPER_PUBLIC_URL's host always work; other names are refused (DNS rebinding).

hosted mode (accounts) is on when DECKHELPER_AUTH_SECRET is set; it needs
  DECKHELPER_DATABASE_URL  the PostgreSQL database (postgres://user:pass@host:5432/db) for accounts and decks
  DECKHELPER_AUTH_SECRET   32+ random characters that sign session cookies (openssl rand -base64 32)
  DECKHELPER_PUBLIC_URL    the site's address, e.g. https://decks.example.com
  RESEND_API_KEY and DECKHELPER_MAIL_FROM   to email login codes (or DECKHELPER_MAIL=console, local testing only)
  DECKHELPER_SESSION_DAYS  how long a login lasts (default 14)
  DECKHELPER_MAIL_DAILY_LIMIT  most login emails per 24 hours, everyone together (default ${DEFAULT_DAILY_EMAILS})
  DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR  wrong login codes per hour, everyone together, before the clients that
                           sent them are paused (default ${DEFAULT_WRONG_CODES_PER_HOUR}; raise it as the member count grows)

${ADMIN_USAGE}`;

function fail(message: string): never {
  console.error(`dh-web: ${message}`);
  process.exit(1);
}

if (ADMIN_COMMANDS.has(process.argv[2] ?? "")) process.exit(await runAdmin(process.argv.slice(2)));

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
    "no-browser": { type: "boolean", default: false },
    "require-auth": { type: "boolean", default: false },
    "trust-proxy": { type: "boolean", default: false },
    "allowed-host": { type: "string", multiple: true, default: [] },
    "no-auth": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const isLoopback = (host: string) => host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
const env = (name: string) => process.env[name]?.trim() || undefined;

if (env("DECKHELPER_PASSWORD_HASH"))
  console.warn("dh-web: DECKHELPER_PASSWORD_HASH is no longer used: logins are emailed codes now (see docs/DEPLOYMENT.md).");

function mailer(limitStore: LimitStore): CodeSender {
  if (env("DECKHELPER_MAIL") === "console") {
    if (values["require-auth"]) fail("DECKHELPER_MAIL=console prints login codes in the log; it isn't allowed with --require-auth.");
    return consoleSender();
  }
  const apiKey = env("RESEND_API_KEY");
  const from = env("DECKHELPER_MAIL_FROM");
  if (!apiKey || !from) fail("hosted mode needs RESEND_API_KEY and DECKHELPER_MAIL_FROM to email login codes.");
  const limit = env("DECKHELPER_MAIL_DAILY_LIMIT");
  const daily = limit ? Number(limit) : DEFAULT_DAILY_EMAILS;
  if (!(Number.isInteger(daily) && daily >= 1)) fail("DECKHELPER_MAIL_DAILY_LIMIT must be a whole number of emails, 1 or more");
  return withDailyLimit(resendSender({ apiKey, from }), daily, limitStore);
}

function publicUrl(): string {
  const value = env("DECKHELPER_PUBLIC_URL");
  if (!value) fail("hosted mode needs DECKHELPER_PUBLIC_URL (the site's address, e.g. https://decks.example.com).");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(`DECKHELPER_PUBLIC_URL isn't a URL: ${value}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname)))
    fail("DECKHELPER_PUBLIC_URL must be https:// (login cookies are HTTPS-only); http:// only for localhost testing.");
  return url.origin;
}

if (env("DECKHELPER_DATABASE"))
  fail("DECKHELPER_DATABASE (a SQLite file) is no longer used: accounts and decks live in PostgreSQL. Set " +
    "DECKHELPER_DATABASE_URL instead (see docs/DEPLOYMENT.md).");

async function loadHosted(): Promise<{ auth: AuthOptions; agent: Agent; database: string; baseURL: string } | undefined> {
  const secret = env("DECKHELPER_AUTH_SECRET");
  if (!secret) return undefined;
  const database = env("DECKHELPER_DATABASE_URL");
  if (!database) fail("hosted mode (DECKHELPER_AUTH_SECRET is set) needs DECKHELPER_DATABASE_URL: the PostgreSQL database for accounts and decks.");
  if (secret.length < 32) fail("DECKHELPER_AUTH_SECRET must be 32+ random characters (openssl rand -base64 32).");
  const days = env("DECKHELPER_SESSION_DAYS");
  const sessionDays = days ? Number(days) : 14;
  if (!(sessionDays >= 1 && sessionDays <= 365)) fail("DECKHELPER_SESSION_DAYS must be a number of days from 1 to 365");
  const wrongCodes = env("DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR");
  const wrongCodesPerHour = wrongCodes ? Number(wrongCodes) : DEFAULT_WRONG_CODES_PER_HOUR;
  if (!(Number.isInteger(wrongCodesPerHour) && wrongCodesPerHour >= 1))
    fail("DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR must be a whole number of wrong codes, 1 or more");
  const baseURL = publicUrl();

  // One pool for everything: decks, accounts and sessions (better-auth), usage, login limits. Nothing connects yet.
  const pool = createPool(database);
  // Login limits and the email cap are counted in the database, so prod and dev sharing it count together.
  const limitStore = databaseLimitStore(pool);
  const deliverCode = mailer(limitStore);
  try {
    await migrateDecks(pool);
    await migrateUsageTable(pool);
  } catch (e) {
    fail(`couldn't open the database at ${redactUrl(database)}: ${(e as Error).message}`);
  }
  const accounts = await openAccounts({ pool, secret, baseURL, deliverCode, sessionDays });
  if (!(await accounts.listUsers()).some((user) => user.role === "admin"))
    console.warn("dh-web: no admin account yet. Add yours with: dh-web users add you@example.com --admin");
  // Deck code outside a signed-in request now throws instead of falling back to a shared store.
  setDefaultStore(null);
  return {
    baseURL,
    database: redactUrl(database),
    auth: { accounts, storeFor: (user) => PostgresStore.forPool(pool, user.id), limitStore, trustProxy: values["trust-proxy"], wrongCodesPerHour },
    agent: new Agent(undefined, {
      onUsage: (owner, entry) => void recordUsage(pool, owner, entry).catch((e) => console.error(`deck-helper: couldn't record agent usage: ${e.message}`)),
    }),
  };
}

const hosted = await loadHosted();
if (values["require-auth"] && !hosted) fail("--require-auth is set but DECKHELPER_AUTH_SECRET is not (see `dh-web --help`).");
if (!hosted && !isLoopback(values.host) && !values["no-auth"])
  fail(`--host ${values.host} would let anyone on the network edit your decks without a login. Set up accounts ` +
    "(DECKHELPER_DATABASE_URL and DECKHELPER_AUTH_SECRET, see `dh-web --help`), or add --no-auth if this is a trusted home network.");

// Local mode: the config's store (deck files, or the database as DECKHELPER_OWNER). Decks load by slug only: the
// CLI may read a deck from any .json path, a web request may not (Deck.filePaths stays off here).
if (!hosted) {
  setDefaultStore(undefined);
  // Open it now: a database with accounts and no (or an unknown) DECKHELPER_OWNER stops the start with the reason,
  // rather than starting and failing every deck request.
  try {
    await deckStore();
  } catch (e) {
    if (e instanceof DeckStoreUnavailable) fail(e.message);
    throw e;
  }
}

const port = Number(values.port);
const shown = values.host === "0.0.0.0" ? "localhost" : values.host;
const url = `http://${shown}:${port}/`;
const allowedHosts = [...(values["allowed-host"] ?? []), ...(hosted ? [new URL(hosted.baseURL).hostname] : [])];

serve({ fetch: createApp(hosted?.agent ?? new Agent(), { auth: hosted?.auth, allowedHosts }).fetch, hostname: values.host, port }, () => {
  console.log(`deck-helper web: ${url}`);
  if (hosted) {
    console.log(`  accounts: on, decks in ${hosted.database}${values["trust-proxy"] ? " (client address from X-Forwarded-For)" : ""}`);
    if (!values["trust-proxy"] && !isLoopback(values.host))
      console.log("  warning: the login cookie is HTTPS-only, so browsers won't log in over plain http:// on the network. Serve it through an HTTPS proxy.");
  } else console.log(`  accounts: off (local mode, decks in ${env("DECKHELPER_DATABASE_URL") ? redactUrl(env("DECKHELPER_DATABASE_URL")!) : "files"})`);
  if (!existsSync(join(DIST, "index.html"))) console.log("  (UI not built yet: run `npm run build` in the repo root)");
  if (!values["no-browser"] && existsSync(join(DIST, "index.html"))) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
});
