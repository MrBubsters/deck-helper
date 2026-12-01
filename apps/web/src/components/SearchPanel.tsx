import { useState } from "react";
import { api } from "../api";
import { dragSource } from "../dnd";
import type { Board, Card, Deck } from "../types";
import type { DeckOps } from "./DeckView";
import CardTile from "./CardTile";

/** Scryfall search beside the deck. Drag a result onto a board, or use the hover buttons. */
export default function SearchPanel({ deck, ops, onClose }: { deck: Deck; ops: DeckOps; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Card[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [inColors, setInColors] = useState(true);

  const ci = Array.from(new Set(deck.commanders.flatMap((c) => deck.cards?.[c]?.color_identity || []))).join("").toLowerCase();
  const inDeck = new Set([...Object.keys(deck.boards.mainboard), ...Object.keys(deck.boards.maybeboard), ...deck.commanders]);

  const run = async () => {
    if (!q.trim()) return;
    setBusy(true);
    setError("");
    try {
      const fmt = deck.format_rules;
      const filters = [
        "game:paper",
        inColors && fmt.known ? `legal:${fmt.id}` : "",
        inColors && fmt.commander && ci ? `id<=${ci}` : inColors && fmt.commander && deck.commanders.length ? "id:c" : "",
      ];
      setResults(await api.search(`${q.trim()} ${filters.filter(Boolean).join(" ")}`, 60));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setResults(null);
    } finally {
      setBusy(false);
    }
  };

  const add = (name: string, board: Board) => ops.add([name], board, "added from search in web editor");

  return (
    <aside className="search-panel">
      <div className="search-head">
        <h3>Scryfall search</h3>
        <button className="detail-close static" onClick={onClose} title="Close search">×</button>
      </div>
      <form onSubmit={(e) => { e.preventDefault(); run(); }} className="search-form">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder='e.g. t:creature o:"create a treasure"' autoFocus />
        <button className="btn primary" disabled={busy}>{busy ? "…" : "Search"}</button>
      </form>
      <label className="search-opt">
        <input type="checkbox" checked={inColors} onChange={(e) => setInColors(e.target.checked)} />{" "}
        {deck.format_rules.commander ? `Within commander's colors, ${deck.format_rules.label}-legal` : `${deck.format_rules.label}-legal only`}
      </label>
      <p className="muted small">Full Scryfall syntax. Drag a card onto Mainboard or Maybeboard.</p>
      {error && <div className="banner warn">{error}</div>}
      {results && results.length === 0 && <p className="muted">No cards found.</p>}
      <div className="search-grid">
        {results?.map((c) => (
          <div key={c.name} {...dragSource(c.name, "search")} className="search-item">
            <CardTile
              name={c.name}
              card={c}
              size="sm"
              dim={inDeck.has(c.name)}
              badge={inDeck.has(c.name) ? "IN DECK" : undefined}
              actions={
                <>
                  <button onClick={() => add(c.name, "mainboard")}>+ main</button>
                  <button onClick={() => add(c.name, "maybeboard")}>+ maybe</button>
                </>
              }
            />
          </div>
        ))}
      </div>
    </aside>
  );
}
