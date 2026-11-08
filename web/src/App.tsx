import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import type { DeckSummary } from "./types";
import DeckView from "./components/DeckView";
import NewDeckDialog from "./components/NewDeckDialog";
import { ToastProvider, useToast } from "./components/Toast";

function useHashSlug(): [string | null, (s: string | null) => void] {
  const read = () => {
    const m = location.hash.match(/^#\/deck\/(.+)$/);
    return m ? decodeURIComponent(m[1]) : null;
  };
  const [slug, setSlugState] = useState<string | null>(read);
  useEffect(() => {
    const on = () => setSlugState(read());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const setSlug = (s: string | null) => {
    location.hash = s ? `#/deck/${encodeURIComponent(s)}` : "";
  };
  return [slug, setSlug];
}

function Shell() {
  const [decks, setDecks] = useState<DeckSummary[]>([]);
  const [slug, setSlug] = useHashSlug();
  const [showNew, setShowNew] = useState(false);
  const toast = useToast();

  const reload = useCallback(() => {
    api.listDecks().then(setDecks).catch((e) => toast.error(String(e.message)));
  }, [toast]);
  useEffect(reload, [reload]);

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">◈</span> Deck Helper
        </div>
        <button className="btn primary wide" onClick={() => setShowNew(true)}>
          + New / Import
        </button>
        <nav className="deck-list">
          {decks.length === 0 && <div className="muted small pad">No decks yet. Create or import one.</div>}
          {decks.map((d) => (
            <a key={d.slug} className={`deck-item ${d.slug === slug ? "active" : ""}`} href={`#/deck/${encodeURIComponent(d.slug)}`}>
              <div className="deck-item-name">{d.name}</div>
              <div className="deck-item-sub">
                {d.commanders.join(" / ") || "no commander"} · <span className={d.cards === 100 ? "ok" : "warn"}>{d.cards}</span>
              </div>
            </a>
          ))}
        </nav>
        <div className="sidebar-foot muted small">
          Data: Scryfall · EDHREC. Decks are stored locally; Moxfield/Archidekt are import sources and publish targets.
        </div>
      </aside>
      <main className="main">
        {slug ? (
          <DeckView key={slug} slug={slug} onChanged={reload} onDeleted={() => { setSlug(null); reload(); }} />
        ) : (
          <div className="welcome">
            <h1>Build better Commander decks.</h1>
            <p className="muted">
              Card art first. EDHREC synergy and Scryfall data behind every suggestion. An agent can work on the same decks
              through the MCP server.
            </p>
            <button className="btn primary" onClick={() => setShowNew(true)}>
              Create or import a deck
            </button>
          </div>
        )}
      </main>
      {showNew && (
        <NewDeckDialog
          onClose={() => setShowNew(false)}
          onCreated={(s) => {
            setShowNew(false);
            reload();
            setSlug(s);
          }}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}
