/**
 * Web app: a JSON API over @deck-helper/core's service layer, the in-app agent (SSE), and the built React UI
 * (dist/). Routes and response shapes are the same as the earlier Python server.
 *
 * With options.auth (a hosted server with accounts), every route but the login pages needs a signed-in user, and
 * runs inside that user's deck store (auth.ts), so it sees only their decks. Agent chats belong to the user who
 * opened them. Security headers and the cross-site check apply either way.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { streamSSE } from "hono/streaming";
import { BadRequest, DeckConflict, DeckStoreUnavailable, HttpError, NotFound, paths, service as svc } from "@deck-helper/core";
import { Agent, LOCAL_OWNER, SCAN_MAX_BYTES, SCAN_MEDIA_TYPES, ScanError, defaultModel, type ScanMediaType } from "./agent.ts";
import { currentUser, installAuth, sameOriginOnly, type AuthOptions } from "./auth.ts";

export const DIST = resolve(import.meta.dirname, "../dist");

/** The largest request body: an 8 MB cover upload, or a 5 MB photo as base64 JSON (about 6.7 MB). */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface AppOptions {
  /** Require a login (see auth.ts). Without it the app is open to anyone who can reach it: local use only. */
  auth?: AuthOptions;
  /**
   * Host names this server answers to, besides loopback names and IP addresses: the public URL's host in hosted
   * mode, or LAN names given with --allowed-host. Any other Host header gets a 421 (see hostAllowed).
   */
  allowedHosts?: string[];
}

/**
 * True when a request's Host is one this server answers to. This stops DNS rebinding: a website that points its own
 * name at 127.0.0.1 makes the browser send that name as Host (and as Origin, so the cross-site check passes). Then it
 * could read and edit local decks and use the agent. Loopback names and IP addresses are always fine (rebinding needs
 * a name the attacker controls); other names must be listed.
 */
export function hostAllowed(host: string | undefined, allowed: readonly string[] = []): boolean {
  if (!host) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("[")) return true; // IPv4, or IPv6 in brackets
  return allowed.some((name) => name.toLowerCase() === hostname);
}

/**
 * Scripts, styles and fonts come only from this server. Images may come from any https host (Scryfall art, and
 * cover images the user links), from data: URLs and from blob: previews of photos and uploads. Without a login
 * (local use) they may also come from http hosts, so a cover linked from an image server on the LAN still shows;
 * a hosted site accepts only https cover links (service.withHttpsCoverLinks), matching its policy.
 */
const contentSecurityPolicy = (hosted: boolean) => ({
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  styleSrc: ["'self'"],
  imgSrc: ["'self'", "data:", "blob:", "https:", ...(hosted ? [] : ["http:"])],
  fontSrc: ["'self'", "data:"],
  connectSrc: ["'self'"],
  objectSrc: ["'none'"],
  baseUri: ["'none'"],
  formAction: ["'self'"],
  frameAncestors: ["'none'"],
});

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".eot": "application/vnd.ms-fontobject",
};

const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : v === "true" || v === "1");
const int = (v: string | undefined, d: number) => (v === undefined || Number.isNaN(Number(v)) ? d : Number(v));
const list = (v: string | undefined) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);

async function body(c: Context): Promise<Record<string, any>> {
  try {
    const b = await c.req.json();
    if (b && typeof b === "object" && !Array.isArray(b)) return b;
  } catch {
    /* empty or invalid body */
  }
  throw new BadRequest("Expected a JSON object body");
}

function need(b: Record<string, any>, ...keys: string[]) {
  for (const k of keys) if (b[k] === undefined || b[k] === null) throw new BadRequest(`Missing field '${k}'`);
}

export function createApp(agent = new Agent(), options: AppOptions = {}) {
  const app = new Hono();

  // ---------------- security (order matters: these run before every route) ----------------
  app.use("*", async (c, next) => {
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    if (!hostAllowed(host, options.allowedHosts)) {
      console.warn(`deck-helper: refused a request for host ${JSON.stringify(host.slice(0, 200))} (add it with --allowed-host if it is yours)`);
      return c.text("This server doesn't answer to that host name.", 421);
    }
    await next();
  });
  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: contentSecurityPolicy(!!options.auth),
      crossOriginEmbedderPolicy: false, // card art is served by Scryfall without CORP headers
      xFrameOptions: "DENY",
      // not "no-referrer": that makes browsers send `Origin: null` on form posts, which sameOriginOnly refuses
      referrerPolicy: "same-origin",
    }),
  );
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Robots-Tag", "noindex, nofollow");
    // deck data must not linger in browser or proxy caches; the cover route sets its own private caching
    if (c.req.path.startsWith("/api/") && !c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
  });
  app.use("*", sameOriginOnly);
  if (options.auth) installAuth(app, options.auth);
  app.use(
    "/api/*",
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "too_large", message: "Request body is too large" }, 413) }),
  );
  const owner = (c: Context) => currentUser(c)?.id ?? LOCAL_OWNER;
  /** Without accounts the one local user is the admin. */
  const isAdmin = (c: Context) => !options.auth || currentUser(c)?.role === "admin";
  app.get("/api/session", (c) => {
    const user = currentUser(c);
    // account: what the UI sends back in X-Deck-Helper-Account (auth.ts), so its calls stay with this account
    return c.json({ auth: !!options.auth, account: user?.id ?? null, user: user ? { email: user.email, role: user.role } : null });
  });

  app.onError((e, c) => {
    if (e instanceof NotFound) return c.json({ error: "not_found", message: e.message }, 404);
    if (e instanceof BadRequest) return c.json({ error: "bad_request", message: e.message }, 400);
    if (e instanceof DeckConflict) return c.json({ error: "conflict", message: e.message }, 409);
    if (e instanceof DeckStoreUnavailable) return c.json({ error: "store_unavailable", message: e.message }, 503);
    if (e instanceof ScanError) return c.json({ error: "scan_failed", message: e.message }, 502);
    if (e instanceof HttpError) return c.json({ error: "upstream_http", status: e.status, url: e.url }, 502);
    console.error(e);
    return c.json({ error: "internal", message: "Internal error (see the server log)" }, 500);
  });

  // ---------------- cards ----------------
  app.get("/api/cards", async (c) => c.json(await svc.cards(c.req.query("names") ?? "")));
  // capped like the agent's card_search tool (175 = one Scryfall page): no paging through all of Scryfall in one request
  app.get("/api/search", async (c) =>
    c.json({ cards: await svc.search(c.req.query("q") ?? "", Math.max(1, Math.min(int(c.req.query("limit"), 60), 175)), c.req.query("order") ?? "edhrec") }));
  app.post("/api/resolve-drop", async (c) => {
    const b = await c.req.json<{ urls?: unknown }>().catch(() => ({ urls: [] }));
    const urls = Array.isArray(b.urls) ? b.urls.filter((u): u is string => typeof u === "string") : [];
    return c.json({ card: await svc.resolveDrop(urls) });
  });
  app.get("/api/autocomplete", async (c) => {
    const q = c.req.query("q") ?? "";
    return c.json({ names: q.length >= 2 ? await svc.autocomplete(q) : [] });
  });

  // ---------------- decks ----------------
  app.get("/api/formats", (c) => c.json({ formats: svc.listFormats() }));
  app.get("/api/decks", async (c) => c.json({ decks: await svc.listDecks() }));
  app.post("/api/decks", async (c) => {
    const b = await body(c);
    need(b, "name");
    return c.json(await svc.createDeck(b.name, { format: b.format, commanders: b.commanders, notes: b.notes ?? "", from_average: !!b.from_average, force: !!b.force }));
  });
  app.post("/api/decks/import-text", async (c) => {
    const b = await body(c);
    need(b, "text", "name");
    return c.json(await svc.importText(b.text, b.name, { format: b.format, commanders: b.commanders, source_url: b.source_url, force: !!b.force }));
  });
  app.post("/api/decks/import-url", async (c) => {
    const b = await body(c);
    need(b, "url");
    return c.json(await svc.importUrl(b.url, { name: b.name, force: !!b.force }));
  });
  app.get("/api/decks/:slug", async (c) =>
    c.json(await svc.getDeck(c.req.param("slug"), { with_cards: bool(c.req.query("cards"), true), history: int(c.req.query("history"), 20) })));
  app.post("/api/decks/:slug/duplicate", async (c) => {
    const b = await body(c).catch(() => ({}) as Record<string, any>);
    return c.json(await svc.duplicateDeck(c.req.param("slug"), { name: b.name }));
  });
  app.delete("/api/decks/:slug", async (c) => c.json(await svc.deleteDeck(c.req.param("slug"))));
  app.patch("/api/decks/:slug", async (c) => {
    let slug = c.req.param("slug");
    const b = await body(c);
    let out: Record<string, unknown> = {};
    if ("name" in b) {
      out = { ...out, ...(await svc.renameDeck(slug, b.name)) };
      slug = out.slug as string; // a rename can move the deck to a new slug; the rest of the patch follows it
    }
    if ("notes" in b) out = { ...out, ...(await svc.setNotes(slug, b.notes, !!b.append)) };
    if ("format" in b) out = { ...out, ...(await svc.setFormat(slug, b.format)) };
    if ("commanders" in b) out = { ...out, ...(await svc.setCommanders(slug, b.commanders)) };
    return c.json(out);
  });
  // Cover art: JSON {card} | {url} | {} (default); raw image body to upload; GET serves an uploaded image.
  app.put("/api/decks/:slug/cover", async (c) => {
    const b = await body(c);
    return c.json(await svc.setCover(c.req.param("slug"), b.card || b.url ? { card: b.card, url: b.url } : null));
  });
  app.post("/api/decks/:slug/cover/upload", async (c) => {
    const len = Number(c.req.header("content-length") ?? 0);
    if (len > svc.COVER_MAX_BYTES) throw new BadRequest("Cover image is larger than 8 MB");
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await svc.uploadCover(c.req.param("slug"), bytes, c.req.header("content-type") ?? ""));
  });
  app.get("/api/decks/:slug/cover", async (c) => {
    const f = await svc.coverFile(c.req.param("slug"));
    if (!f) return c.json({ error: "not_found", message: "No uploaded cover" }, 404);
    return c.body(f.bytes, 200, {
      "Content-Type": f.type, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=31536000, immutable",
      // with accounts, two people on one browser can each have a deck with this slug: cache per login
      ...(options.auth ? { Vary: "Cookie" } : {}),
    });
  });
  app.get("/api/decks/:slug/text", async (c) =>
    c.text(await svc.deckText(c.req.param("slug"), { include_maybe: bool(c.req.query("maybe"), true), tags: bool(c.req.query("tags"), false) })));
  app.get("/api/decks/:slug/combos", async (c) => c.json(await svc.combos(c.req.param("slug"), int(c.req.query("almost_limit"), 40))));
  app.get("/api/decks/:slug/bracket", async (c) => c.json(await svc.bracket(c.req.param("slug"))));
  app.get("/api/decks/:slug/blocks", async (c) => c.json(await svc.getBlocks(c.req.param("slug"))));
  app.post("/api/decks/:slug/blocks", async (c) => {
    const b = await body(c);
    need(b, "name");
    return c.json(await svc.editBlock(c.req.param("slug"), b.name, { purpose: b.purpose, rename: b.rename, add: b.add, remove: b.remove, accept: b.accept }));
  });
  app.delete("/api/decks/:slug/blocks/:name", async (c) => c.json(await svc.deleteBlock(c.req.param("slug"), c.req.param("name"))));
  app.post("/api/decks/:slug/blocks/review", async (c) => {
    const b = await body(c).catch(() => ({}) as Record<string, any>);
    return c.json(await svc.reviewSuggestions(c.req.param("slug"), { accept: b.accept, dismiss_rest: !!b.dismiss_rest }));
  });
  app.post("/api/decks/:slug/cards", async (c) => {
    const b = await body(c);
    need(b, "names");
    return c.json(await svc.addCards(c.req.param("slug"), b.names, { board: b.board ?? "mainboard", reason: b.reason ?? "" }));
  });
  app.post("/api/decks/:slug/cards/remove", async (c) => {
    const b = await body(c);
    need(b, "names");
    return c.json(await svc.removeCards(c.req.param("slug"), b.names, { board: b.board ?? "mainboard", reason: b.reason ?? "" }));
  });
  app.post("/api/decks/:slug/cards/move", async (c) => {
    const b = await body(c);
    need(b, "names");
    return c.json(await svc.moveCards(c.req.param("slug"), b.names, { src: b.src ?? "maybeboard", dst: b.dst ?? "mainboard", reason: b.reason ?? "" }));
  });
  app.put("/api/decks/:slug/cards/qty", async (c) => {
    const b = await body(c);
    need(b, "name", "qty");
    return c.json(await svc.setQuantity(c.req.param("slug"), b.name, Number(b.qty), { board: b.board ?? "mainboard", reason: b.reason ?? "" }));
  });
  app.post("/api/decks/:slug/compare", async (c) => {
    const b = await body(c);
    need(b, "cards");
    if (typeof b.cards !== "object" || Array.isArray(b.cards)) throw new BadRequest("'cards' must be an object of card name -> quantity");
    return c.json(await svc.comparePhysical(c.req.param("slug"), b.cards));
  });
  app.get("/api/decks/:slug/tokens", async (c) => c.json(await svc.deckTokens(c.req.param("slug"), { maybe: bool(c.req.query("maybe"), false) })));
  app.get("/api/decks/:slug/manabase", async (c) => {
    const fm = c.req.query("free_mulligan");
    return c.json(await svc.manabase(c.req.param("slug"), {
      sims: int(c.req.query("sims"), 8000), variants: bool(c.req.query("variants"), true),
      free_mulligan: fm === undefined ? undefined : bool(fm, true),
    }));
  });
  app.put("/api/decks/:slug/manabase-settings", async (c) => c.json(await svc.setManabaseSettings(c.req.param("slug"), await body(c))));
  app.get("/api/decks/:slug/analyze", async (c) => c.json(await svc.analyze(c.req.param("slug"), bool(c.req.query("role_cards"), true))));
  app.get("/api/decks/:slug/history", async (c) => c.json({ history: await svc.history(c.req.param("slug"), int(c.req.query("n"), 50)) }));
  app.get("/api/decks/:slug/publish", async (c) => {
    const slug = c.req.param("slug");
    return c.json({ ...(await svc.publishPlan(slug)), diff: await svc.diff(slug) });
  });
  app.post("/api/decks/:slug/mark-synced", async (c) => c.json(await svc.markSynced(c.req.param("slug"))));
  app.post("/api/decks/:slug/link", async (c) => {
    const b = await body(c);
    need(b, "url");
    return c.json(await svc.linkSource(c.req.param("slug"), b.url));
  });

  // ---------------- recommendations / EDHREC ----------------
  app.post("/api/recommend", async (c) => {
    const b = await body(c);
    return c.json(await svc.recommendCards({
      deck: b.deck, commanders: b.commanders, colors: b.colors, themes: b.themes, queries: b.queries, roles: b.roles, types: b.types,
      text: b.text, max_usd: b.max_usd, no_game_changers: !!b.no_game_changers, new_only: !!b.new_only, since: b.since,
      include_lands: b.include_lands ?? true, budget_page: b.budget_page, limit: Number(b.limit ?? 40), with_text: true,
    }));
  });
  app.get("/api/commanders", async (c) =>
    c.json(await svc.findCommanders({ text: c.req.query("text"), colors: c.req.query("colors"), theme: c.req.query("theme"), limit: int(c.req.query("limit"), 25) })));
  app.get("/api/edhrec/commander", async (c) =>
    c.json(await svc.edhrecCommander(list(c.req.query("names")), { theme: c.req.query("theme"), budget: c.req.query("budget"), per_list: int(c.req.query("per_list"), 15) })));
  app.get("/api/edhrec/themes", async (c) => c.json({ themes: await svc.edhrecThemes(int(c.req.query("limit"), 500)) }));
  app.get("/api/edhrec/combos", async (c) => c.json({ combos: await svc.edhrecCombos(list(c.req.query("names")), int(c.req.query("limit"), 20)) }));

  // ---------------- agent ----------------
  app.get("/api/config", async (c) => {
    const status = await agent.status();
    if (isAdmin(c)) return c.json({ ...paths(), agent_model: defaultModel(), agent: status });
    // members: no server paths, and no setup hints (they name server folders and can't be acted on anyway)
    const { hint: _hint, ...shared } = status;
    return c.json({ agent_model: defaultModel(), agent: shared });
  });
  app.post("/api/agent/sessions", async (c) => {
    const st = await agent.status();
    if (!st.available) return c.json({ error: "agent_unavailable", detail: st.reason ?? "agent unavailable" }, 503);
    const b = await body(c).catch(() => ({}) as Record<string, any>);
    const s = agent.newSession(typeof b.deck === "string" ? b.deck : null, owner(c));
    return c.json({ id: s.id, deck: s.deck, model: defaultModel() });
  });
  app.post("/api/agent/sessions/:sid/messages", async (c) => {
    const sid = c.req.param("sid");
    const session = agent.get(sid, owner(c)); // 404 before streaming starts, also for someone else's chat
    const b = await body(c);
    if (typeof b.deck === "string" && b.deck) session.deck = b.deck; // the page's deck, which a rename may have moved
    const text = String(b.text ?? "").trim();
    if (!text) throw new BadRequest("empty message");
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      for await (const ev of agent.chat(sid, text, b.model, owner(c))) await stream.writeSSE({ data: JSON.stringify(ev) });
    });
  });

  // ---------------- photo scan ----------------
  const scanning = new Set<string>(); // one photo at a time per user: each costs agent budget
  // One photo per request (a base64 data URL); the answer is the Scryfall-checked cards seen in it.
  app.post("/api/scan", async (c) => {
    const st = await agent.status();
    if (!st.available) return c.json({ error: "agent_unavailable", message: `${st.reason ?? "Claude is unavailable."} ${st.hint ?? ""}`.trim() }, 503);
    const b = await body(c);
    need(b, "image");
    const m = /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
    if (!m) throw new BadRequest("'image' must be a base64 data URL");
    if (!(SCAN_MEDIA_TYPES as readonly string[]).includes(m[1])) throw new BadRequest(`Unsupported image type ${m[1]} (use JPEG, PNG, WebP or GIF)`);
    if (m[2].length * 0.75 > SCAN_MAX_BYTES) throw new BadRequest("Image is larger than 5 MB");
    const who = owner(c);
    if (scanning.has(who)) return c.json({ error: "busy", message: "A photo is already being read. Wait for it to finish." }, 429);
    scanning.add(who);
    try {
      return c.json(await agent.scan({ media_type: m[1] as ScanMediaType, data: m[2] }, b.model, who));
    } finally {
      scanning.delete(who);
    }
  });

  // ---------------- UI (built React app) ----------------
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/")) return c.json({ error: "not_found", message: `No route ${c.req.path}` }, 404);
    if (!existsSync(join(DIST, "index.html")))
      return c.text("UI not built. Run `npm run build` (repo root), or use `npm run dev` for the dev server on :5173.", 503);
    let file: string;
    try {
      file = normalize(join(DIST, decodeURIComponent(c.req.path)));
    } catch {
      return c.text("Bad path", 400); // malformed %-escape
    }
    // DIST + separator, so a sibling folder such as dist-old/ can't pass the check
    const target = file.startsWith(DIST + sep) && existsSync(file) && statSync(file).isFile() ? file : join(DIST, "index.html");
    const ext = extname(target);
    if (target.includes(`${DIST}/assets/`)) c.header("Cache-Control", "public, max-age=31536000, immutable");
    return c.body(readFileSync(target), 200, { "Content-Type": MIME[ext] ?? "application/octet-stream" });
  });

  return app;
}
