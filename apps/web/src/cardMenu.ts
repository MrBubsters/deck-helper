import type { Board, Card, Deck } from "./types";
import type { DeckOps } from "./components/DeckView";
import type { MenuItem } from "./components/ContextMenu";

/** Legendary creatures, Backgrounds, and anything whose text says it can be your commander. */
export function isCommanderCandidate(card?: Card): boolean {
  if (!card) return false;
  const front = (card.type_line || "").split("//")[0];
  if (/can be your commander/i.test(card.oracle_text || "")) return true;
  return front.includes("Legendary") && (front.includes("Creature") || front.includes("Background"));
}

const BOARD_LABEL: Record<Board, string> = { mainboard: "mainboard", maybeboard: "maybeboard", sideboard: "sideboard" };
/** History reason suffix, so the deck's history shows where a change came from. */
const FROM_MENU = "from the right-click menu in the web editor";

/** Toggle the card in each block, plus a field for a new block. Only cards in the deck proper (main or commander) have blocks. */
export function blockMenuItems(deck: Deck, ops: DeckOps, name: string): MenuItem[] {
  return [
    ...(deck.blocks || []).map((b) => {
      const on = b.cards.includes(name);
      return { label: b.suggested ? `${b.name} (suggested)` : b.name, checked: on, run: () => ops.setBlock(b.name, name, !on) };
    }),
    { label: "New block", sep: !!deck.blocks?.length, input: { placeholder: "New block…", onSubmit: (block) => ops.setBlock(block, name, true) } },
  ];
}

/**
 * The right-click menu for a card in the deck: the same actions as its detail pane.
 * `onOpen` shows the detail pane (left out where there is none); `onGone` runs when the card leaves the view it was in.
 */
export function cardMenuItems(
  deck: Deck,
  ops: DeckOps,
  name: string,
  board: Board | "commanders",
  { onOpen, onGone }: { onOpen?: () => void; onGone?: () => void } = {},
): MenuItem[] {
  const items: MenuItem[] = [];
  if (onOpen) items.push({ label: "Open details", run: onOpen });

  if (board === "commanders") {
    items.push(
      { label: "Blocks", sep: items.length > 0, children: blockMenuItems(deck, ops, name) },
      { label: "Use as deck art", run: () => ops.setCover({ card: name }) },
      { label: "Remove as commander (back to the 99)", sep: true, run: () => { ops.setCommanders(deck.commanders.filter((c) => c !== name)); onGone?.(); } },
    );
    return items;
  }

  const qty = deck.boards[board]?.[name] ?? 0;
  items.push({ label: "Add a copy", sep: items.length > 0, run: () => ops.setQty(name, qty + 1, board, `added a copy ${FROM_MENU}`) });
  if (qty > 1) items.push({ label: "Remove a copy", run: () => ops.setQty(name, qty - 1, board, `removed a copy ${FROM_MENU}`) });

  const targets: Board[] = ["mainboard", "maybeboard"];
  // Commander decks have no sideboard; still offer a way out for a card that ended up in one.
  if (!deck.format_rules.commander || board === "sideboard") targets.push("sideboard");
  targets.filter((b) => b !== board).forEach((b, i) => {
    items.push({ label: `Move to ${BOARD_LABEL[b]}`, sep: i === 0, run: () => { ops.move([name], board, b, `moved ${FROM_MENU}`); onGone?.(); } });
  });

  if (board === "mainboard") items.push({ label: "Blocks", sep: true, children: blockMenuItems(deck, ops, name) });

  const canLead = deck.format_rules.commander && board === "mainboard" && isCommanderCandidate(deck.cards?.[name]);
  if (canLead) {
    items.push({ label: deck.commanders.length ? "Replace commander with this" : "Make commander", sep: true, run: () => { ops.setCommanders([name]); onGone?.(); } });
    if (deck.commanders.length === 1) items.push({ label: "Add as partner / background", run: () => { ops.setCommanders([...deck.commanders, name]); onGone?.(); } });
  }
  items.push({ label: "Use as deck art", sep: !canLead, run: () => ops.setCover({ card: name }) });
  items.push({
    label: qty > 1 ? `Remove all ${qty} copies` : "Remove",
    sep: true,
    danger: true,
    run: () => { ops.setQty(name, 0, board, `removed ${FROM_MENU}`); onGone?.(); },
  });
  return items;
}
