import type { HistoryEntry } from "./types.ts"; // extension, so Node can load this module in tests

/** What the History tab lists: only changes to the cards, or every logged change. */
export type HistoryFilter = "cards" | "all";

/** Actions that change which cards are in the deck (or where they are). */
const CARD_ACTIONS = new Set(["add", "remove", "move", "set-commander", "import", "seed"]);
/** Card actions whose entries list the cards they touched, one name per copy. */
const LISTS_COPIES = new Set(["add", "remove", "move"]);
/** Changes made this close together, of the same kind and for the same reason, are shown as one. */
const MERGE_WINDOW_MS = 10 * 60 * 1000;

export const isCardChange = (entry: Pick<HistoryEntry, "action">) => CARD_ACTIONS.has(entry.action);

export interface HistoryItem {
  action: string;
  board: string;
  reason: string;
  /** When the latest change in the item was made. */
  at: string;
  /** The cards (or block names) involved, with the number of copies, in the order they were first touched. */
  cards: { name: string; qty: number }[];
  /** How many logged changes the item stands for. */
  times: number;
}

export interface HistoryDay {
  /** The day as YYYY-MM-DD. */
  day: string;
  items: HistoryItem[];
}

const time = (at: string) => new Date(at).getTime();
const sameCards = (item: HistoryItem, entry: HistoryEntry) =>
  item.cards.length === entry.cards.length && entry.cards.every((name, i) => item.cards[i].name === name);

/**
 * The history as the tab shows it: newest first, split by day. Runs of the same kind of change are merged:
 * card adds, removes and moves on one board for one reason become a single item listing every card, and a
 * repeated change to the same thing (a block edited five times) becomes one item counted five times.
 */
export function historyDays(entries: HistoryEntry[], filter: HistoryFilter = "all"): HistoryDay[] {
  const days: HistoryDay[] = [];
  let last: HistoryItem | undefined; // the item the next (later) entry may merge into
  let lastAt = 0;
  let latestDay = "";
  for (const entry of entries) {
    // The log's order is what happened. Its times are each writer's local clock, so a deck edited from two time
    // zones can step back a few hours: such an entry stays under the day already reached.
    if (entry.at.slice(0, 10) > latestDay) latestDay = entry.at.slice(0, 10);
    if (filter === "cards" && !isCardChange(entry)) continue;
    const at = time(entry.at);
    const day = latestDay;
    const mergeable = last && days.at(-1)?.day === day && last.action === entry.action && last.board === entry.board
      && last.reason === (entry.reason ?? "") && Math.abs(at - lastAt) <= MERGE_WINDOW_MS
      && (LISTS_COPIES.has(entry.action) || sameCards(last, entry));
    if (mergeable && last) {
      if (LISTS_COPIES.has(entry.action)) addCards(last, entry.cards);
      last.times += 1;
      last.at = entry.at;
    } else {
      last = { action: entry.action, board: entry.board, reason: entry.reason ?? "", at: entry.at, cards: [], times: 1 };
      addCards(last, entry.cards);
      if (days.at(-1)?.day !== day) days.push({ day, items: [] });
      days.at(-1)!.items.push(last);
    }
    lastAt = at;
  }
  return days.reverse().map((d) => ({ day: d.day, items: d.items.reverse() }));
}

function addCards(item: HistoryItem, names: string[]): void {
  for (const name of names) {
    const have = item.cards.find((c) => c.name === name);
    if (have) have.qty += 1;
    else item.cards.push({ name, qty: 1 });
  }
}

/** Copies added, removed and moved across the entries. */
export function cardTotals(entries: HistoryEntry[]): { added: number; removed: number; moved: number } {
  const count = (action: string) => entries.filter((e) => e.action === action).reduce((n, e) => n + e.cards.length, 0);
  return { added: count("add"), removed: count("remove"), moved: count("move") };
}

const BOARD_LABELS: Record<string, string> = { mainboard: "main deck", maybeboard: "maybeboard", sideboard: "sideboard", commanders: "commanders" };

/** A history entry's board in words: "main deck", "main deck → maybeboard"; "" for changes to the whole deck. */
export function boardLabel(board: string): string {
  if (!board || board === "all" || board === "blocks") return "";
  return board.split("->").map((b) => BOARD_LABELS[b] ?? b).join(" → ");
}
