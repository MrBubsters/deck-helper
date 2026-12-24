import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { boardLabel, cardTotals, historyDays, isCardChange, type HistoryFilter, type HistoryItem } from "../historyView";
import type { Deck, HistoryEntry } from "../types";
import { useCardPane, type CardPane } from "./cardPane";
import { useToast } from "./Toast";
import { useStoredChoice } from "./viewScale";

const FILTERS: readonly HistoryFilter[] = ["cards", "all"];
/** The sign shown before each card of an add, remove or move. */
const SIGNS: Record<string, string> = { add: "+", remove: "−", move: "→" };
const ACTION_LABELS: Record<string, string> = { add: "added", remove: "removed", move: "moved", "set-commander": "commander", blocks: "blocks", manabase: "mana settings" };

const dayLabel = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
const timeLabel = (at: string) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function Item({ item, deck, cardPane }: { item: HistoryItem; deck: Deck; cardPane: CardPane }) {
  const sign = SIGNS[item.action];
  const board = boardLabel(item.board);
  return (
    <div className={`hist ${item.action}`}>
      <div className="hist-head">
        <span className={`tag ${item.action}`}>{ACTION_LABELS[item.action] ?? item.action}</span>
        {board && <span className="muted small">{board}</span>}
        {!sign && item.times > 1 && <span className="muted small">×{item.times}</span>}
        <span className="muted small" title={new Date(item.at).toLocaleString()}>{timeLabel(item.at)}</span>
      </div>
      {item.cards.length > 0 && (
        <div className={`hist-cards ${sign ? "signed" : ""}`}>
          {item.cards.map((c) => (
            <span key={c.name} className="hist-card">
              {sign && <b className="hist-sign">{sign}</b>}
              {/* A card still in the deck opens in the card pane; one that has left it is plain text. */}
              {sign && deck.cards?.[c.name] ? <span className="name" {...cardPane.opens(c.name)}>{c.name}</span> : c.name}
              {c.qty > 1 && <span className="muted"> ×{c.qty}</span>}
            </span>
          ))}
        </div>
      )}
      {item.reason && <div className="hist-reason">{item.reason}</div>}
    </div>
  );
}

/** The deck's change log, newest first and split by day; card changes only, or everything. */
export default function HistoryTab({ deck }: { deck: Deck }) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [filter, setFilter] = useStoredChoice<HistoryFilter>("dh.historyFilter", "cards", FILTERS);
  const cardPane = useCardPane(deck);
  const toast = useToast();
  // `deck` changes with every edit, so the log stays current while the tab is open.
  useEffect(() => {
    let live = true;
    api.history(deck.slug, 100000).then((h) => live && setEntries(h)).catch((e) => live && toast.error(e.message));
    return () => { live = false; };
  }, [deck, toast]);

  const days = useMemo(() => historyDays(entries ?? [], filter), [entries, filter]);
  if (!entries) return <div className="tab-status pad muted">Loading…</div>;

  const totals = cardTotals(entries);
  const other = entries.filter((e) => !isCardChange(e)).length;
  return (
    <div className={`history-tab ${cardPane.hostClass}`}>
      <div className="history">
        <div className="hist-bar">
          <div className="hist-totals">
            <span><b className="ok">+{totals.added}</b> added</span>
            <span><b className="bad">−{totals.removed}</b> removed</span>
            <span><b>{totals.moved}</b> moved</span>
            <span className="muted">{other} other change{other === 1 ? "" : "s"}</span>
          </div>
          <div className="seg">
            <button className={filter === "cards" ? "active" : ""} onClick={() => setFilter("cards")} title="Cards added, removed and moved, imports and commander changes">Card changes</button>
            <button className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")} title="Also block edits, renames, cover, format and mana settings">Everything</button>
          </div>
        </div>
        {days.map((d) => (
          <section key={d.day} className="hist-day">
            <h4>{dayLabel(d.day)}</h4>
            {d.items.map((item, i) => <Item key={`${item.at}-${i}`} item={item} deck={deck} cardPane={cardPane} />)}
          </section>
        ))}
        {days.length === 0 && (
          <div className="pad muted">{entries.length === 0 ? "No history yet." : "No card changes yet. Everything shows the other changes."}</div>
        )}
      </div>
      {cardPane.pane}
    </div>
  );
}
