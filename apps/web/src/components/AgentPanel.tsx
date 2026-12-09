import { useEffect, useRef, useState } from "react";
import { agentApi, type AgentEvent, type AgentStatus } from "../api";
import type { Deck } from "../types";
import type { DeckOps } from "./DeckView";
import { useToast } from "./Toast";

interface ToolCall {
  id: string;
  name: string;
  input?: unknown;
  ok?: boolean;
  preview?: string;
  pending: boolean;
}
interface Turn {
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  tools: ToolCall[];
  error?: string;
  model?: string;
}

const SUGGESTIONS = [
  "What are the weakest cards in this deck and what should replace them?",
  "Find 3 card draw spells under $5 that fit the plan.",
  "Check the mana base: do I have enough lands and ramp?",
  "What new cards from the last 6 months should I consider?",
];

interface Props {
  deck: Deck;
  ops: DeckOps;
  /** A prompt sent from elsewhere in the UI (e.g. "Suggest blocks"); nonce makes repeats distinct. */
  request?: { text: string; nonce: number } | null;
  onClose: () => void;
}

export default function AgentPanel({ deck, ops, request, onClose }: Props) {
  const handled = useRef<number | null>(null);
  const [model, setModel] = useState<string>(() => {
    try { return localStorage.getItem("dh.agentModel") || ""; } catch { return ""; }
  });
  const pickModel = (m: string) => {
    setModel(m);
    try { localStorage.setItem("dh.agentModel", m); } catch { /* ignore */ }
  };
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [sid, setSid] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const toast = useToast();

  useEffect(() => {
    agentApi.status().then((st) => {
      setStatus(st);
      setModel((m) => (m && st.models?.some((x) => x.id === m) ? m : st.model || ""));
    }).catch((e) => toast.error(e.message));
  }, [toast]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [turns, busy]);

  const ensureSession = async () => {
    if (sid) return sid;
    const r = await agentApi.session(deck.slug);
    setSid(r.id);
    return r.id;
  };

  const patchLast = (fn: (t: Turn) => Turn) =>
    setTurns((ts) => (ts.length ? [...ts.slice(0, -1), fn(ts[ts.length - 1])] : ts));

  const send = async (text: string) => {
    const msg = text.trim();
    if (!msg || busy) return;
    setInput("");
    setBusy(true);
    setTurns((ts) => [...ts, { role: "user", text: msg, tools: [] }, { role: "assistant", text: "", tools: [] }]);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const id = await ensureSession();
      await agentApi.chat(id, msg, model || undefined, ctrl.signal, (ev: AgentEvent) => {
        switch (ev.type) {
          case "text":
            patchLast((t) => ({ ...t, text: t.text + ev.text }));
            break;
          case "thinking":
            patchLast((t) => ({ ...t, thinking: (t.thinking || "") + ev.text }));
            break;
          case "tool_start":
            patchLast((t) => ({ ...t, tools: [...t.tools, { id: `pending-${t.tools.length}`, name: ev.name, pending: true }] }));
            break;
          case "tool_use":
            patchLast((t) => {
              const tools = [...t.tools];
              const i = tools.findIndex((x) => x.pending && x.name === ev.name && x.input === undefined);
              const call: ToolCall = { id: ev.id, name: ev.name, input: ev.input, pending: true };
              if (i >= 0) tools[i] = call; else tools.push(call);
              return { ...t, tools };
            });
            break;
          case "tool_result":
            patchLast((t) => ({ ...t, tools: t.tools.map((x) => (x.id === ev.id ? { ...x, ok: ev.ok, preview: ev.preview, pending: false } : x)) }));
            break;
          case "deck_changed":
            if (ev.slug && ev.slug !== deck.slug) ops.renamed(ev.slug);
            else ops.refresh();
            break;
          case "error":
            patchLast((t) => ({ ...t, error: ev.message }));
            break;
          case "done":
            patchLast((t) => ({ ...t, model: ev.model ?? undefined })); // null: the server could not tell which model answered
            break;
        }
      }, deck.slug);
    } catch (e) {
      if ((e as Error).name !== "AbortError") patchLast((t) => ({ ...t, error: (e as Error).message }));
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  };

  useEffect(() => {
    if (!request || handled.current === request.nonce || !status?.available || busy) return;
    handled.current = request.nonce;
    send(request.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, status, busy]);

  const stop = () => abortRef.current?.abort();

  return (
    <aside className="agent">
      <div className="agent-head">
        <div>
          <b>Agent</b>
          {status?.available && status.models && (
            <select className="model-pick" value={model} onChange={(e) => pickModel(e.target.value)} title="Model for your next message" disabled={busy}>
              {status.models.map((m) => (
                <option key={m.id} value={m.id}>{m.label} · {m.note}</option>
              ))}
            </select>
          )}
        </div>
        <div className="row gap">
          {turns.length > 0 && (
            <button className="btn small ghost" onClick={() => { setTurns([]); setSid(null); }} disabled={busy}>New chat</button>
          )}
          <button className="btn small ghost" onClick={onClose} aria-label="Close">×</button>
        </div>
      </div>

      {status && !status.available && (
        <div className="agent-setup">
          <p><b>The agent isn't configured yet.</b></p>
          <p className="small">{status.reason}</p>
          {status.hint && <p className="small muted">{status.hint}</p>}
          <p className="small muted">Restart <code>dh-web</code> after setting the key.</p>
        </div>
      )}

      <div className="agent-log">
        {turns.length === 0 && status?.available && (
          <div className="agent-empty">
            <p className="muted small">Ask about <b>{deck.name}</b>. The agent reads the deck and its plan, uses EDHREC and Scryfall, and can edit the deck (it logs a reason for every change).</p>
            <div className="suggest">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="btn small" onClick={() => send(s)}>{s}</button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} className={`turn ${t.role}`}>
            {t.role === "user" ? (
              <div className="bubble user">{t.text}</div>
            ) : (
              <>
                {t.thinking && (
                  <details className="thinking">
                    <summary className="muted small">Thinking</summary>
                    <div className="small muted">{t.thinking}</div>
                  </details>
                )}
                {t.tools.map((c) => (
                  <details key={c.id} className={`toolcall ${c.pending ? "pending" : c.ok === false ? "bad" : "ok"}`}>
                    <summary>
                      <span className="tc-dot" />
                      <code>{c.name}</code>
                      {c.input !== undefined && <span className="muted small"> {shortArgs(c.input)}</span>}
                    </summary>
                    {c.input !== undefined && <pre className="small">{JSON.stringify(c.input, null, 1)}</pre>}
                    {c.preview && <pre className="small muted">{c.preview}</pre>}
                  </details>
                ))}
                {t.text && <div className="bubble assistant">{t.text}</div>}
                {t.error && <div className="bubble error">{t.error}</div>}
                {t.model && <div className="muted tiny">{t.model}</div>}
                {busy && i === turns.length - 1 && !t.text && <div className="muted small working">Working…</div>}
              </>
            )}
          </div>
        ))}
        <div ref={bottom} />
      </div>

      <form
        className="agent-input"
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
      >
        <textarea
          rows={2}
          value={input}
          disabled={!status?.available}
          placeholder={status?.available ? "Ask the agent… (Enter to send, Shift+Enter for a new line)" : "Agent not configured"}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send(input);
            }
          }}
        />
        {busy ? (
          <button type="button" className="btn" onClick={stop}>Stop</button>
        ) : (
          <button type="submit" className="btn primary" disabled={!status?.available || !input.trim()}>Send</button>
        )}
      </form>
    </aside>
  );
}

function shortArgs(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  return Object.entries(o)
    .filter(([k]) => k !== "reason")
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(", ") : typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ")
    .slice(0, 120);
}
