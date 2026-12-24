import { useState } from "react";
import { overlapRows, sharedCounts } from "../blockOverlap";
import { ManaCost } from "../brand";
import type { Block, Deck } from "../types";

/**
 * The Blocks tab's Overlap view: one row per card that is in two or more blocks, one column per block, and a
 * dot where the card is tagged. Clicking a block's heading keeps only that block's cards.
 */
export default function BlockOverlap({ blocks, deck, onMenu }: {
  blocks: Block[];
  deck: Deck;
  /** Right-click handler for a card (its deck and block actions). */
  onMenu: (name: string) => (e: React.MouseEvent) => void;
}) {
  const [focus, setFocus] = useState<string | null>(null);
  // The focused block may have been renamed or deleted since it was clicked.
  const focused = blocks.some((b) => b.name === focus) ? focus : null;
  const all = overlapRows(blocks);
  const rows = focused ? overlapRows(blocks, focused) : all;
  const shared = sharedCounts(all);
  const tagged = new Set(blocks.flatMap((b) => b.cards)).size;

  if (all.length === 0)
    return <div className="pad muted">No card is in more than one block yet, so there is no overlap to show.</div>;

  return (
    <section className="overlap">
      <p className="muted small overlap-summary">
        <b>{all.length}</b> of <b>{tagged}</b> tagged cards are in two or more blocks.{" "}
        {focused ? (
          <>
            Showing the <b>{rows.length}</b> in “{focused}”. <button className="link" onClick={() => setFocus(null)}>Show all</button>
          </>
        ) : (
          "Click a block's name to see only its cards."
        )}
      </p>
      <div className="overlap-scroll">
        <table className="overlap-table">
          <thead>
            <tr>
              <th scope="col" className="overlap-card">Card</th>
              {blocks.map((b) => (
                <th key={b.name} scope="col" className={`overlap-block ${focused === b.name ? "focus" : ""} ${b.suggested ? "suggested" : ""}`}>
                  <button
                    onClick={() => setFocus(focused === b.name ? null : b.name)}
                    aria-pressed={focused === b.name}
                    title={`${b.name}: ${shared[b.name] || 0} of its ${b.cards.length} cards are also in another block${b.suggested ? " (suggested block)" : ""}`}
                  >
                    <span className="overlap-block-name">{b.name}</span>
                    <span className="overlap-block-count">{shared[b.name] || 0}</span>
                  </button>
                </th>
              ))}
              <th scope="col" className="overlap-total">Blocks</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name} onContextMenu={onMenu(r.name)}>
                <th scope="row" className="overlap-card">
                  <div className="overlap-card-in">
                    <span className="name" title={r.name}>{r.name}</span>
                    <ManaCost cost={deck.cards?.[r.name]?.mana_cost} size={12} />
                  </div>
                </th>
                {blocks.map((b) => {
                  const inBlock = r.blocks.includes(b.name);
                  return (
                    <td key={b.name} className={`overlap-cell ${focused === b.name ? "focus" : ""}`} title={inBlock ? `${r.name} is in “${b.name}”` : undefined}>
                      {inBlock && <span className="overlap-dot" role="img" aria-label={`in ${b.name}`} />}
                    </td>
                  );
                })}
                <td className="overlap-total">{r.blocks.length}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
