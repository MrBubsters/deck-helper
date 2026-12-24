import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { HISTORY_RANGES, boardLabel, cardTotals, entriesInRange, historyDays, isCardChange, widerRange, type HistoryFilter, type HistoryItem, type HistoryRange } from "../historyView";
import type { Deck, HistoryEntry } from "../types";
import { useCardPane, type CardPane } from "./cardPane";
import { useToast } from "./Toast";
import { useStoredChoice } from "./viewScale";

const FILTERS: readonly HistoryFilter[] = ["cards", "all"];
const RANGE_LABELS: Record<HistoryRange, string> = { "1m": "Last month", "3m": "3 months", "6m": "6 months", all: "Entire history" };
const RANGE_WORDS: Record<HistoryRange, string> = { "1m": "the last month", "3m": "the last 3 months", "6m": "the last 6 months", all: "the entire history" };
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

  const [range, setRange] = useStoredChoice<HistoryRange>("dh.historyRange", "1m", HISTORY_RANGES);
  const shown = useMemo(() => entriesInRange(entries ?? [], range), [entries, range]);
  const days = useMemo(() => historyDays(shown, filter), [shown, filter]);
  if (!entries) return <div className="tab-status pad muted">Loading…</div>;

  const totals = cardTotals(shown);
  const other = shown.filter((e) => !isCardChange(e)).length;
  const older = entries.length - shown.length;
  // The next range that shows more than this one: skipping, say, 3 months when nothing lies between 1 and 3.
  let wider = widerRange(range);
  while (wider && wider !== "all" && entriesInRange(entries, wider).length === shown.length) wider = widerRange(wider);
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
          <div className="seg" title="How far back to look">
            {HISTORY_RANGES.map((r) => <button key={r} className={range === r ? "active" : ""} onClick={() => setRange(r)}>{RANGE_LABELS[r]}</button>)}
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
          <div className="pad muted">
            {entries.length === 0 ? "No history yet." : shown.length === 0 ? `No changes in ${RANGE_WORDS[range]}.` : `No card changes in ${RANGE_WORDS[range]}. Everything shows the other changes.`}
          </div>
        )}
        {older > 0 && wider && (
          <div className="hist-more">
            <span className="muted small">{older} older change{older === 1 ? "" : "s"} not shown.</span>
            <button className="btn small" onClick={() => setRange(wider)}>Show {RANGE_WORDS[wider]}</button>
            {wider !== "all" && <button className="btn small ghost" onClick={() => setRange("all")}>Show the entire history</button>}
          </div>
        )}
      </div>
      {cardPane.pane}
    </div>
  );
}
