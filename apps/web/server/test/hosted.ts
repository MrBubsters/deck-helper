/** Test helpers for a hosted app (accounts, per-user decks). Not a test file itself. */

import assert from "node:assert/strict";
import { after } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PostgresStore, createPool, migrateDecks, type Pool } from "@deck-helper/store-postgres";
import { SESSION_COOKIE, openAccounts, type Accounts } from "../accounts.ts";
import { Agent } from "../agent.ts";
import { createApp } from "../app.ts";
import type { AuthOptions } from "../auth.ts";
import { databaseLimitStore } from "../limits.ts";
import { migrateUsageTable } from "../usage.ts";

export const HOST = "deck.example";
export const ORIGIN = `https://${HOST}`;
export { SESSION_COOKIE };

/** An agent whose Claude client never answers (no network, no key). */
export const noClaude = () => new Agent(() => ({}) as unknown as Anthropic);

const running: (() => Promise<void>)[] = [];
after(async () => {
  for (const stop of running.splice(0)) await stop();
});

/**
 * A fresh, empty PostgreSQL database for one test: PGlite (Postgres compiled to WASM) behind its wire-protocol
 * server, so `pg` talks to it as to a real server. PGlite is a single session that every connection shares, so the
 * returned pool keeps one connection (two in use at once would share one transaction); the server takes a few more
 * so other sequential clients (admin commands) can connect while that one sits idle. Everything is closed after the
 * test file.
 */
export async function testDatabase(): Promise<{ url: string; pool: Pool; db: PGlite }> {
  const db = await PGlite.create();
  // a random port; the test files run in parallel, so try another if this one is taken
  let server: PGLiteSocketServer, port: number;
  for (let attempt = 1; ; attempt++) {
    port = 30000 + Math.floor(Math.random() * 20000);
    server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 8 });
    try {
      await server.start();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 10) throw error;
    }
  }
  const url = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
  const pool = createPool(url, { max: 1 });
  running.push(async () => {
    await pool.end();
    await server.stop();
    await db.close();
  });
  return { url, pool, db };
}

export interface Hosted {
  app: ReturnType<typeof createApp>;
  accounts: Accounts;
  pool: Pool;
  /** The last code emailed to each address. */
  codes: Map<string, string>;
  storeOf: (email: string) => Promise<PostgresStore>;
}

/** A hosted app with accounts: alice@example.com (admin) and bob@example.com (member). */
export async function hostedApp(extra: Partial<AuthOptions> = {}, agent = noClaude()): Promise<Hosted> {
  const { pool } = await testDatabase();
  await migrateDecks(pool);
  await migrateUsageTable(pool);
  const codes = new Map<string, string>();
  const accounts = await openAccounts({
    pool, secret: "test-secret-".padEnd(40, "x"), baseURL: ORIGIN, deliverCode: (email, code) => codes.set(email, code),
  });
  await accounts.addUser("alice@example.com", "admin");
  await accounts.addUser("bob@example.com");
  // allowedHosts as main.ts sets it: the public URL's host
  const app = siteApp(pool, accounts, extra, agent);
  const storeOf = async (email: string) => PostgresStore.forPool(pool, (await accounts.findUser(email))!.id);
  return { app, accounts, pool, codes, storeOf };
}

/** One site's app on a database, as main.ts builds it (login limits counted in the database). */
function siteApp(pool: Pool, accounts: Accounts, extra: Partial<AuthOptions> = {}, agent = noClaude()) {
  return createApp(agent, {
    auth: { accounts, storeFor: (user) => PostgresStore.forPool(pool, user.id), limitStore: databaseLimitStore(pool), ...extra },
    allowedHosts: [HOST],
  });
}

/** A second site on the same database (prod and dev): its own process state, the same accounts, codes and decks. */
export async function secondSite(hosted: Hosted, extra: Partial<AuthOptions> = {}): Promise<Hosted["app"]> {
  const accounts = await openAccounts({
    pool: hosted.pool, secret: "test-secret-".padEnd(40, "x"), baseURL: ORIGIN, deliverCode: (email, code) => hosted.codes.set(email, code),
  });
  return siteApp(hosted.pool, accounts, extra);
}

type RequestInit = { method?: string; cookie?: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> };

/** A request as a browser on the app's own page sends it (origin: the hosted site, or a local one). */
export function request(path: string, init: RequestInit = {}, origin = ORIGIN) {
  const headers: Record<string, string> = { host: new URL(origin).host, ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = init.cookie;
  const method = init.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    headers.origin ??= origin;
    headers["sec-fetch-site"] ??= "same-origin";
  }
  return new Request(`${origin}${path}`, { method, headers, body: init.body });
}

export const LOCAL_ORIGIN = "http://localhost:8787";
/** A request to a local (no accounts) server, as its own page sends it. */
export const localRequest = (path: string, init: RequestInit = {}) => request(path, init, LOCAL_ORIGIN);

export const formHeaders = { "content-type": "application/x-www-form-urlencoded" };
export const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
export const askCode = (app: Hosted["app"], email: string, headers: Record<string, string> = {}, next = "/") =>
  app.request(request("/login", { method: "POST", headers: { ...formHeaders, ...headers }, body: form({ email, next }) }));
export const sendCode = (app: Hosted["app"], email: string, code: string, headers: Record<string, string> = {}, next = "/") =>
  app.request(request("/login/verify", { method: "POST", headers: { ...formHeaders, ...headers }, body: form({ email, code, next }) }));

export const sessionCookie = (res: Response) =>
  res.headers.getSetCookie().find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`) && !/Max-Age=0/i.test(cookie));

/** Logs in through the real pages and returns the Cookie header for later requests. */
export async function logIn(hosted: Hosted, email: string, headers: Record<string, string> = {}): Promise<string> {
  assert.equal((await askCode(hosted.app, email, headers)).status, 200);
  const code = hosted.codes.get(email);
  assert.ok(code, `no code was sent to ${email}`);
  const res = await sendCode(hosted.app, email, code, headers);
  assert.equal(res.status, 303, await res.clone().text());
  const cookie = sessionCookie(res);
  assert.ok(cookie, `no session cookie in ${res.headers.getSetCookie()}`);
  return cookie.split(";")[0];
}
