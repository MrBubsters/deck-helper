/** Test helpers for a hosted app (accounts, per-user decks). Not a test file itself. */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type Anthropic from "@anthropic-ai/sdk";
import { SqliteDeckStore, openDeckDatabase } from "@deck-helper/core";
import { SESSION_COOKIE, openAccounts, type Accounts } from "../accounts.ts";
import { Agent } from "../agent.ts";
import { createApp } from "../app.ts";
import type { AuthOptions } from "../auth.ts";

export const HOST = "deck.example";
export const ORIGIN = `https://${HOST}`;
export { SESSION_COOKIE };

/** An agent whose Claude client never answers (no network, no key). */
export const noClaude = () => new Agent(() => ({}) as unknown as Anthropic);

export interface Hosted {
  app: ReturnType<typeof createApp>;
  accounts: Accounts;
  db: DatabaseSync;
  /** The last code emailed to each address. */
  codes: Map<string, string>;
  storeOf: (email: string) => Promise<SqliteDeckStore>;
}

/** A hosted app with accounts: alice@example.com (admin) and bob@example.com (member). */
export async function hostedApp(extra: Partial<AuthOptions> = {}, agent = noClaude()): Promise<Hosted> {
  const db = openDeckDatabase(join(mkdtempSync(join(tmpdir(), "dh-hosted-")), "deck-helper.db"));
  const codes = new Map<string, string>();
  const accounts = await openAccounts({
    db, secret: "test-secret-".padEnd(40, "x"), baseURL: ORIGIN, deliverCode: (email, code) => codes.set(email, code),
  });
  await accounts.addUser("alice@example.com", "admin");
  await accounts.addUser("bob@example.com");
  // allowedHosts as main.ts sets it: the public URL's host
  const app = createApp(agent, { auth: { accounts, storeFor: (user) => new SqliteDeckStore(db, user.id), ...extra }, allowedHosts: [HOST] });
  const storeOf = async (email: string) => new SqliteDeckStore(db, (await accounts.findUser(email))!.id);
  return { app, accounts, db, codes, storeOf };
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
