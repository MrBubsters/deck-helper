import type { FormatInfo, ManabaseResult, ManabaseSettings, TokensResult } from "./types";
import { serialQueue } from "./serialQueue";
import type { Analysis, Board, BlocksResult, BracketAnswer, Candidate, Card, CombosResult, Deck, DeckSummary, HistoryEntry, PublishPlan, RecommendResult } from "./types";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The session ended (expired, logged out elsewhere, server restarted): go to the login page and come back here. */
function goToLogin(): void {
  const here = window.location.pathname + window.location.search + window.location.hash;
  window.location.assign(`/login?next=${encodeURIComponent(here)}`);
}

export interface Session {
  /** Whether this server requires a login (then the UI shows "Log out"). */
  auth: boolean;
  /** The signed-in account's id; null without accounts. */
  account: string | null;
  user: { email: string; role: "admin" | "member" } | null;
}

let pageSession: Promise<Session> | null = null;
/** The account this page loaded as. Fetched once (again only after a failure) and then fixed for the page's life. */
function loadSession(): Promise<Session> {
  pageSession ??= fetch("/api/session")
    .then(async (res) => {
      if (res.status === 401) goToLogin();
      if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
      return (await res.json()) as Session;
    })
    .catch((e) => {
      pageSession = null;
      throw e;
    });
  return pageSession;
}

/**
 * Headers that bind a call to the page's account: if someone else has logged in on this browser since, the server
 * refuses the call (409 account_changed) instead of running it against the other account's decks.
 */
async function accountHeaders(): Promise<Record<string, string>> {
  const { account } = await loadSession();
  return account ? { "X-Deck-Helper-Account": account } : {};
}

/**
 * When the tab is shown again, checks that the browser is still logged in as the page's account; reloads (or goes
 * to the login page) if not, so a tab left open never shows the old account's decks after a switch. Returns a stop.
 */
export function watchAccount(): () => void {
  const check = async () => {
    if (document.visibilityState !== "visible") return;
    const page = await loadSession().catch(() => null);
    if (!page?.auth) return;
    const res = await fetch("/api/session").catch(() => null);
    if (!res) return;
    if (res.status === 401) return goToLogin();
    const now = (await res.json().catch(() => null)) as Session | null;
    if (now && now.account !== page.account) window.location.reload();
  };
  document.addEventListener("visibilitychange", check);
  return () => document.removeEventListener("visibilitychange", check);
}

/** The server says another account logged in on this browser: this page still shows the old one, so reload it. */
function reloadIfAccountChanged(status: number, body: string): void {
  if (status === 409 && body.includes('"account_changed"')) window.location.reload();
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(await accountHeaders()), ...(init?.headers || {}) },
  });
  if (res.status === 401) goToLogin();
  const text = await res.text();
  reloadIfAccountChanged(res.status, text);
  if (!res.ok) {
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.message || j.detail || (j.error ? `${j.error}${j.status ? ` (${j.status})` : ""}` : text);
    } catch {
      /* plain text */
    }
    throw new ApiError(res.status, msg || `HTTP ${res.status}`);
  }
  const ct = res.headers.get("content-type") || "";
  return (ct.includes("json") ? JSON.parse(text) : text) as T;
}

const post = <T,>(path: string, body: unknown) => req<T>(path, { method: "POST", body: JSON.stringify(body) });
const put = <T,>(path: string, body: unknown) => req<T>(path, { method: "PUT", body: JSON.stringify(body) });
const patch = <T,>(path: string, body: unknown) => req<T>(path, { method: "PATCH", body: JSON.stringify(body) });

export interface MutationResult {
  added?: string[];
  removed?: string[];
  moved?: string[];
  not_found?: string[];
  not_in_board?: string[];
  count: number;
}

export interface ScanResult {
  cards: { name: string; qty: number; certain: boolean; read_as: string; card: Card }[];
  not_found: { read_as: string; qty: number }[];
  unreadable: number;
  model: string;
}

export interface CompareResult {
  slug: string;
  expected_count: number;
  physical_count: number;
  matched: number;
  in_sync: boolean;
  missing: { name: string; expected: number; physical: number }[];
  extra: { name: string; expected: number; physical: number; board: Board | null }[];
}

export const api = {
  /** Whether this server requires a login, and whose page this is (fixed when the page loads). */
  session: loadSession,
  listDecks: () => req<{ decks: DeckSummary[] }>("/api/decks").then((r) => r.decks),
  getDeck: (slug: string) => req<Deck>(`/api/decks/${encodeURIComponent(slug)}?cards=true&history=20`),
  formats: () => req<{ formats: FormatInfo[] }>("/api/formats").then((r) => r.formats),
  createDeck: (b: { name: string; format?: string; commanders?: string[]; notes?: string; from_average?: boolean }) =>
    post<{ slug: string }>("/api/decks", b),
  importText: (b: { text: string; name: string; format?: string; source_url?: string; commanders?: string[] }) =>
    post<{ slug: string }>("/api/decks/import-text", b),
  importUrl: (b: { url: string; name?: string }) => post<{ slug: string }>("/api/decks/import-url", b),
  setCover: (slug: string, cover: { card?: string; url?: string } | null) => put<unknown>(`/api/decks/${slug}/cover`, cover ?? {}),
  uploadCover: async (slug: string, file: File) => {
    const res = await fetch(`/api/decks/${slug}/cover/upload`, { method: "POST", headers: { "Content-Type": file.type, ...(await accountHeaders()) }, body: file });
    if (!res.ok) {
      const text = await res.text();
      reloadIfAccountChanged(res.status, text);
      let message = "";
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? "";
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.status, message || `HTTP ${res.status}`);
    }
    return res.json();
  },
  duplicateDeck: (slug: string, name?: string) => post<{ slug: string; name: string }>(`/api/decks/${slug}/duplicate`, { name }),
  deleteDeck: (slug: string) => req<{ deleted: string }>(`/api/decks/${slug}`, { method: "DELETE" }),
  patchDeck: (slug: string, b: { name?: string; notes?: string; commanders?: string[]; format?: string }) => patch<unknown>(`/api/decks/${slug}`, b),
  deckText: (slug: string, maybe = true, tags = false) => req<string>(`/api/decks/${slug}/text?maybe=${maybe}&tags=${tags}`),

  combos: (slug: string, almostLimit = 40) => req<CombosResult>(`/api/decks/${slug}/combos?almost_limit=${almostLimit}`),
  getBlocks: (slug: string) => req<BlocksResult>(`/api/decks/${slug}/blocks`),
  editBlock: (slug: string, b: { name: string; purpose?: string; rename?: string; add?: string[]; remove?: string[]; accept?: boolean }) =>
    post<unknown>(`/api/decks/${slug}/blocks`, b),
  deleteBlock: (slug: string, name: string) => req<unknown>(`/api/decks/${slug}/blocks/${encodeURIComponent(name)}`, { method: "DELETE" }),
  reviewBlocks: (slug: string, b: { accept?: string[]; dismiss_rest?: boolean }) => post<unknown>(`/api/decks/${slug}/blocks/review`, b),

  addCards: (slug: string, names: string[], board: Board, reason = "") =>
    post<MutationResult>(`/api/decks/${slug}/cards`, { names, board, reason }),
  removeCards: (slug: string, names: string[], board: Board, reason = "") =>
    post<MutationResult>(`/api/decks/${slug}/cards/remove`, { names, board, reason }),
  moveCards: (slug: string, names: string[], src: Board, dst: Board, reason = "") =>
    post<MutationResult>(`/api/decks/${slug}/cards/move`, { names, src, dst, reason }),
  setQty: (slug: string, name: string, qty: number, board: Board, reason = "") =>
    put<MutationResult>(`/api/decks/${slug}/cards/qty`, { name, qty, board, reason }),

  /**
   * Read the cards in one photo (a base64 data URL). The server reads one photo per user at a time (429 otherwise),
   * so a batch of photos is sent one after another; a failed photo doesn't stop the rest.
   */
  scan: serialQueue((image: string) => post<ScanResult>("/api/scan", { image })),
  comparePhysical: (slug: string, cards: Record<string, number>) => post<CompareResult>(`/api/decks/${slug}/compare`, { cards }),
  tokens: (slug: string) => req<TokensResult>(`/api/decks/${slug}/tokens`),
  manabase: (slug: string) => req<ManabaseResult>(`/api/decks/${slug}/manabase`),
  setManabaseSettings: (slug: string, b: ManabaseSettings & { clear?: boolean }) => put<{ manabase: ManabaseSettings | null }>(`/api/decks/${slug}/manabase-settings`, b),
  analyze: (slug: string) => req<Analysis>(`/api/decks/${slug}/analyze?role_cards=true`),
  bracket: (slug: string) => req<BracketAnswer>(`/api/decks/${slug}/bracket`),
  history: (slug: string, n = 100) => req<{ history: HistoryEntry[] }>(`/api/decks/${slug}/history?n=${n}`).then((r) => r.history),
  publish: (slug: string) => req<PublishPlan>(`/api/decks/${slug}/publish`),
  markSynced: (slug: string) => post<unknown>(`/api/decks/${slug}/mark-synced`, {}),
  link: (slug: string, url: string) => post<{ sources: Record<string, string> }>(`/api/decks/${slug}/link`, { url }),

  cards: (names: string[]) => req<{ cards: Card[]; not_found: string[] }>(`/api/cards?names=${encodeURIComponent(names.join(";"))}`),
  search: (q: string, limit = 60) => req<{ cards: Card[] }>(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`).then((r) => r.cards),
  resolveDrop: (urls: string[]) => post<{ card: Card | null }>("/api/resolve-drop", { urls }).then((r) => r.card),
  autocomplete: (q: string) => req<{ names: string[] }>(`/api/autocomplete?q=${encodeURIComponent(q)}`).then((r) => r.names),

  recommend: (b: Record<string, unknown>) => post<RecommendResult>("/api/recommend", b),
  themes: () => req<{ themes: { theme: string; slug: string; num_decks: number }[] }>("/api/edhrec/themes").then((r) => r.themes),
};

export interface AgentModel {
  id: string;
  label: string;
  note: string;
}

export interface AgentStatus {
  available: boolean;
  model?: string;
  models?: AgentModel[];
  effort?: string;
  reason?: string;
  hint?: string;
}

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; name: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; preview: string }
  | { type: "deck_changed"; slug?: string }
  | { type: "error"; message: string }
  | { type: "done"; usage: { input: number; output: number; cache_read: number }; model: string };

export const agentApi = {
  status: () => req<{ agent: AgentStatus }>("/api/config").then((r) => r.agent),
  session: (deck: string) => post<{ id: string }>("/api/agent/sessions", { deck }),
  /** Streams SSE events from the agent; resolves when the stream ends. */
  chat: async (sid: string, text: string, model: string | undefined, signal: AbortSignal, onEvent: (e: AgentEvent) => void, deck?: string) => {
    const res = await fetch(`/api/agent/sessions/${sid}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await accountHeaders()) },
      body: JSON.stringify({ text, model, deck }),
      signal,
    });
    if (!res.ok || !res.body) {
      const body = await res.text();
      reloadIfAccountChanged(res.status, body);
      throw new ApiError(res.status, body || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split("\n")) {
          if (line.startsWith("data: ")) onEvent(JSON.parse(line.slice(6)) as AgentEvent);
        }
      }
    }
  },
};

export type { Candidate };
