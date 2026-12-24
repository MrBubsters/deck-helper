import { useEffect, useState } from "react";
import type { Deck } from "../types";
import CardDetail from "./CardDetail";

/**
 * The card pane: a card's art, cost, type, rules text and price, shown beside a tab when one of its cards is
 * clicked. One call gives a tab everything it needs:
 *
 *   const cardPane = useCardPane(deck);
 *   <div className={`my-tab ${cardPane.hostClass}`}>    // lays the pane out to the right of the content
 *     <div>… <span {...cardPane.opens(name)}>{name}</span> …</div>   // any element can open a card
 *     {cardPane.pane}
 *   </div>
 *
 * The host element must have exactly two children: the tab's content, then `pane`. Clicking the open card
 * again closes the pane, and so does switching decks.
 */
export function useCardPane(deck: Deck) {
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => setSelected(null), [deck.slug]);
  const toggle = (name: string) => setSelected((current) => (current === name ? null : name));

  /**
   * Props for any element (a name, a row, an image) that should open `name` in the pane: click, Enter and
   * Space all work, and the element is marked while its card is open. Spread them onto the element.
   */
  const opens = (name: string) => ({
    "data-card-open": "",
    role: "button" as const,
    tabIndex: 0,
    "aria-pressed": selected === name,
    title: `${name} (click for the card)`,
    onClick: () => toggle(name),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      toggle(name);
    },
  });

  return {
    /** The open card's name, or null. */
    selected,
    opens,
    toggle,
    close: () => setSelected(null),
    /** Class for the element that holds the tab's content and `pane`. */
    hostClass: selected ? "card-pane-host with-card-pane" : "card-pane-host",
    /** The pane itself, or null while no card is open. */
    pane: selected ? <CardDetail key={selected} name={selected} card={deck.cards?.[selected]} onClose={() => setSelected(null)} /> : null,
  };
}

export type CardPane = ReturnType<typeof useCardPane>;
