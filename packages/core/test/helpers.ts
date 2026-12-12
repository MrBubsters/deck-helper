import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

/**
 * Point decks + cache at fresh temp dirs (config reads env on every access). The database URL is blanked so a
 * DECKHELPER_DATABASE_URL in a developer's .env never sends test decks to a real database ("" reads as unset).
 */
export function isolate(): { decks: string; cache: string } {
  const root = mkdtempSync(join(tmpdir(), "dh-core-test-"));
  const decks = join(root, "decks");
  const cache = join(root, "cache");
  process.env.DECKHELPER_DECKS_DIR = decks;
  process.env.DECKHELPER_CACHE_DIR = cache;
  process.env.DECKHELPER_DATABASE_URL = "";
  return { decks, cache };
}

export const FIXTURES = join(import.meta.dirname, "fixtures");

/** Replace global fetch with a router: (method, url, body) -> JSON value or {status, body}. */
export function mockFetch(route: (method: string, url: string, body: any) => unknown) {
  const calls: Array<{ method: string; url: string; body: any }> = [];
  const m = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const out = route(method, url, body) as any;
    if (out && typeof out === "object" && "status" in out && "error" in out)
      return new Response(JSON.stringify(out.error), { status: out.status, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  });
  return { calls, restore: () => m.mock.restore() };
}
