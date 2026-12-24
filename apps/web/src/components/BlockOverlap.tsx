import { useState } from "react";
import { markSymbols, overlapColumns, overlapRows } from "../blockOverlap";
import { ManaCost, ManaSymbol } from "../brand";
import type { Block, Card, Deck } from "../types";
import type { CardPane } from "./cardPane";

/** Mana symbol size by how many symbols share one cell, so five colors still fit. */
const MARK_SIZES = [15, 15, 13, 11, 10, 10];

/**
 * What marks a card in a block's column: the colored mana symbols of its cost (or the colorless symbol when
 * it has no colored one), a land symbol for a land, and a plain dot for a card whose cost isn't known.
 */
function CardMark({ card }: { card?: Card }) {
  const symbols = markSymbols(card?.mana_cost);
  if (symbols.length === 0) {
    return /\bLand\b/.test(card?.type_line ?? "") ? <ManaSymbol token="land" size={MARK_SIZES[1]} /> : <span className="overlap-dot" />;
  }
  const size = MARK_SIZES[Math.min(symbols.length, MARK_SIZES.length - 1)];
  return <>{symbols.map((s) => <ManaSymbol key={s} token={s} size={size} />)}</>;
}

/**
 * The Blocks tab's Overlap view: one row per card that is in two or more blocks, one column per block that
 * shares cards (the block sharing the most first), and the card's mana symbols where it is tagged. A line joins
 * a card's marks, the row ends with its blocks' names, and pointing at a card lights up those blocks' headings. Clicking a block's name keeps only that
 * block's cards.
 */
export default function BlockOverlap({ blocks, deck, onMenu, cardPane }: {
  blocks: Block[];
  deck: Deck;
  /** Right-click handler for a card (its deck and block actions). */
  onMenu: (name: string) => (e: React.MouseEvent) => void;
  /** Clicking a card's name shows the card in the tab's card pane. */
  cardPane: CardPane;
}) {
  const [focus, setFocus] = useState<string | null>(null);
  /** The card under the pointer; its blocks' headings are lit. */
  const [pointed, setPointed] = useState<string | null>(null);
  const { columns, unshared, shared } = overlapColumns(blocks);
  // The focused block may have been renamed or deleted, or may no longer share a card, since it was clicked.
  const focused = columns.some((b) => b.name === focus) ? focus : null;
  const total = overlapRows(columns).length;
  const rows = overlapRows(columns, focused);
  const tagged = new Set(blocks.flatMap((b) => b.cards)).size;
  const lit = new Set(rows.find((r) => r.name === pointed)?.blocks);

  if (total === 0)
    return <div className="pad muted">No card is in more than one block yet, so there is no overlap to show.</div>;

  return (
    <section className="overlap">
      <p className="muted small overlap-summary">
        <b>{total}</b> of <b>{tagged}</b> tagged cards are in two or more blocks.{" "}
        {focused ? (
          <>
            Showing the <b>{rows.length}</b> in “{focused}”. <button className="link" onClick={() => setFocus(null)}>Show all</button>
          </>
        ) : (
          "Click a block's name to see only its cards."
        )}
      </p>
      <div className="overlap-scroll">
        <table className="overlap-table" onMouseLeave={() => setPointed(null)}>
          <thead>
            <tr>
              <th scope="col" className="overlap-card">Card</th>
              {columns.map((b, i) => (
                <th
                  key={b.name} scope="col"
                  className={`overlap-block ${i % 2 ? "" : "band"} ${focused === b.name ? "focus" : ""} ${lit.has(b.name) ? "lit" : ""} ${b.suggested ? "suggested" : ""}`}
                >
                  <button
                    onClick={() => setFocus(focused === b.name ? null : b.name)}
                    aria-pressed={focused === b.name}
                    title={`${b.name}: ${shared[b.name]} of its ${b.cards.length} cards are also in another block${b.suggested ? " (suggested block)" : ""}`}
                  >
                    <span className="overlap-block-name">{b.name}</span>
                    <span className="overlap-block-count">{shared[b.name]}</span>
                  </button>
                </th>
              ))}
              <th scope="col" className="overlap-names">Blocks</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const first = columns.findIndex((b) => b.name === r.blocks[0]);
              const last = columns.findIndex((b) => b.name === r.blocks[r.blocks.length - 1]);
              const mark = <CardMark card={deck.cards?.[r.name]} />;
              return (
                <tr key={r.name} onContextMenu={onMenu(r.name)} onMouseEnter={() => setPointed(r.name)}>
                  <th scope="row" className="overlap-card">
                    <div className="overlap-card-in">
                      <span className="name" {...cardPane.opens(r.name)}>{r.name}</span>
                      <ManaCost cost={deck.cards?.[r.name]?.mana_cost} size={12} />
                    </div>
                  </th>
                  {columns.map((b, i) => {
                    const inBlock = r.blocks.includes(b.name);
                    // The line that joins this card's dots: from its first block's column to its last.
                    const join = i === first ? "join-start" : i === last ? "join-end" : i > first && i < last ? "join" : "";
                    return (
                      <td
                        key={b.name}
                        className={`overlap-cell ${i % 2 ? "" : "band"} ${focused === b.name ? "focus" : ""} ${join}`}
                        title={inBlock ? `${r.name} is in “${b.name}”` : undefined}
                      >
                        {inBlock ? <span className="overlap-mark" role="img" aria-label={`in ${b.name}`}>{mark}</span> : <span className="overlap-dot empty" />}
                      </td>
                    );
                  })}
                  <td className="overlap-names">{r.blocks.join(" · ")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {unshared.length > 0 && (
        <p className="muted small overlap-unshared">
          Not shown, because {unshared.length === 1 ? "it shares" : "they share"} no cards with another block: {unshared.join(", ")}.
        </p>
      )}
    </section>
  );
}
