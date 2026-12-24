/**
 * How the Cards tab groups and orders a board: pure functions over the deck, so the UI stays a view and the rules
 * are testable. A group is a heading with its cards; `sortBy` orders the cards inside each group (ties by name).
 */
import type { Board, Card, Deck } from "./types.ts"; // extensions, so Node can load this module in tests

export const TYPE_ORDER = ["Commander", "Creature", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment", "Land", "Other"];

/**
 * The group a card is shown under (front face). Lands always go under Land, even artifact lands (Darksteel Citadel)
 * and land creatures (Dryad Arbor), matching the deck's land count; other types follow TYPE_ORDER.
 */
export function primaryType(card?: Card | null): string {
  const tl = (card?.type_line || "").split("//")[0];
  if (tl.includes("Land")) return "Land";
  for (const t of TYPE_ORDER) if (t !== "Commander" && t !== "Other" && tl.includes(t)) return t;
  return "Other";
}

export const GROUP_BY = ["type", "block", "cmc", "color", "subtype", "rarity", "set", "none"] as const;
export type GroupBy = (typeof GROUP_BY)[number];
export const GROUP_LABEL: Record<GroupBy, string> = { type: "Type", block: "Block", cmc: "Mana value", color: "Color", subtype: "Subtype", rarity: "Rarity", set: "Set", none: "None" };

export const SORT_BY = ["cmc", "name", "color", "type", "price", "rarity", "set"] as const;
export type SortBy = (typeof SORT_BY)[number];
export const SORT_LABEL: Record<SortBy, string> = { cmc: "Mana value", name: "Name", color: "Color", type: "Type", price: "Price", rarity: "Rarity", set: "Set" };

/** `also`: the other group a double-faced spell // land card is listed under too. */
export type Entry = { name: string; qty: number; card?: Card; also?: string };
/** `block`: the block's real name when grouping by block (a drop on the group adds the card to that block). */
export type Group = { type: string; block?: string; entries: Entry[] };

const COLORS = ["W", "U", "B", "R", "G"];
const COLOR_GROUP: Record<string, string> = { W: "White", U: "Blue", B: "Black", R: "Red", G: "Green" };
const COLOR_GROUP_ORDER = ["White", "Blue", "Black", "Red", "Green", "Multicolor", "Colorless", "Land"];
const RARITY_ORDER = ["mythic", "rare", "uncommon", "common", "special", "bonus"];
const MAX_CMC_GROUP = 7; // "7+"

const front = (card?: Card) => (card?.type_line || "").split("//")[0];
const isLand = (card?: Card) => primaryType(card) === "Land";
const cardColors = (card?: Card) => COLORS.filter((c) => card?.colors?.includes(c));
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Subtypes on the front face ("Human Wizard" → ["Human", "Wizard"]). */
export function subtypes(card?: Card): string[] {
  const after = front(card).split(/\s+[—-]\s+/)[1];
  return after ? after.trim().split(/\s+/) : [];
}

/** The color group a card goes under: lands on their own, then mono colors, Multicolor and Colorless. */
export function colorGroup(card?: Card): string {
  if (isLand(card)) return "Land";
  const cs = cardColors(card);
  return cs.length === 0 ? "Colorless" : cs.length > 1 ? "Multicolor" : COLOR_GROUP[cs[0]];
}

/** Rank for sorting by color: mono colors in WUBRG order, then pairs, triples..., then colorless, then lands. */
const colorRank = (card?: Card) => {
  if (isLand(card)) return 2_000_000;
  const cs = cardColors(card);
  if (!cs.length) return 1_000_000;
  // Same number of colors sort together, and within that by WUBRG position (a base-5 number below 5^5).
  return cs.length * 10_000 + cs.reduce((s, c) => s * 5 + COLORS.indexOf(c), 0);
};
const rarityRank = (card?: Card) => {
  const i = RARITY_ORDER.indexOf(card?.rarity ?? "");
  return i < 0 ? RARITY_ORDER.length : i;
};
/** Sort by set code (a to z); cards with no set data go last. */
const setRank = (a?: Card, b?: Card) => (a?.set ?? "\uffff").localeCompare(b?.set ?? "\uffff");
const typeRank = (card?: Card) => TYPE_ORDER.indexOf(primaryType(card));
const cmcOf = (card?: Card) => card?.cmc ?? 99;

/** Order two cards: the chosen key first, then mana value, then name. Price sorts most expensive first. */
export function compareEntries(a: Entry, b: Entry, sortBy: SortBy): number {
  const byName = a.name.localeCompare(b.name);
  const byCmc = cmcOf(a.card) - cmcOf(b.card);
  switch (sortBy) {
    case "name": return byName;
    case "cmc": return byCmc || byName;
    case "color": return colorRank(a.card) - colorRank(b.card) || byCmc || byName;
    case "type": return typeRank(a.card) - typeRank(b.card) || byCmc || byName;
    case "rarity": return rarityRank(a.card) - rarityRank(b.card) || byCmc || byName;
    case "set": return setRank(a.card, b.card) || byName;
    case "price": return (b.card?.usd ?? -1) - (a.card?.usd ?? -1) || byName;
  }
}

/** Groups for one board. Grouping by block only applies to the mainboard (blocks hold mainboard cards); elsewhere it groups by type. */
export function groupCards(deck: Deck, board: Board, groupBy: GroupBy, sortBy: SortBy): Group[] {
  const cards = deck.boards[board] || {};
  const entries: Entry[] = Object.entries(cards).map(([name, qty]) => ({ name, qty, card: deck.cards?.[name] }));
  const by = groupBy === "block" && board !== "mainboard" ? "type" : groupBy;
  let groups: Group[];
  if (by === "block") groups = byBlock(deck, entries);
  else if (by === "type") groups = byType(entries);
  else if (by === "none") groups = entries.length ? [{ type: "All cards", entries }] : [];
  else {
    const key = by === "cmc" ? cmcGroup : by === "color" ? colorGroup : by === "rarity" ? rarityGroup : by === "set" ? setGroup : subtypeGroup(entries);
    const map = new Map<string, Entry[]>();
    for (const e of entries) {
      const k = key(e.card);
      map.set(k, [...(map.get(k) ?? []), e]);
    }
    const order = by === "cmc" ? cmcOrder : by === "color" ? listOrder(COLOR_GROUP_ORDER) : by === "rarity" ? listOrder([...RARITY_ORDER.map(capital), "Unknown"]) : by === "set" ? setOrder : subtypeOrder(map);
    groups = [...map.keys()].sort(order).map((type) => ({ type, entries: map.get(type)! }));
  }
  for (const g of groups) g.entries.sort((a, b) => compareEntries(a, b, sortBy));
  return groups;
}

function byType(entries: Entry[]): Group[] {
  const groups = new Map<string, Group>();
  const add = (type: string, e: Entry) => {
    if (!groups.has(type)) groups.set(type, { type, entries: [] });
    groups.get(type)!.entries.push(e);
  };
  for (const e of entries) {
    const t = primaryType(e.card);
    // Modal double-faced spell // land cards (Agadeem's Awakening) are listed under their spell type and under Land.
    const landBack = e.card?.layout === "modal_dfc" && t !== "Land" && (e.card.type_line || "").split("//")[1]?.includes("Land");
    add(t, landBack ? { ...e, also: "Land" } : e);
    if (landBack) add("Land", { ...e, also: t });
  }
  return TYPE_ORDER.filter((t) => groups.has(t)).map((t) => groups.get(t)!);
}

function byBlock(deck: Deck, entries: Entry[]): Group[] {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const out: Group[] = [];
  const tagged = new Set<string>();
  for (const b of deck.blocks || []) {
    const inBlock = b.cards.filter((n) => byName.has(n)).map((n) => byName.get(n)!);
    inBlock.forEach((e) => tagged.add(e.name));
    out.push({ type: b.suggested ? `${b.name} (suggested)` : b.name, block: b.name, entries: inBlock }); // empty blocks stay as drop targets
  }
  const rest = entries.filter((e) => !tagged.has(e.name));
  if (rest.length) out.push({ type: "Untagged", entries: rest });
  return out;
}

/** Mana value groups "0" to "6", then "7+"; lands get their own group so they don't swamp "0". */
function cmcGroup(card?: Card): string {
  if (isLand(card)) return "Land";
  if (card?.cmc == null) return "Unknown";
  const v = Math.floor(card.cmc);
  return v >= MAX_CMC_GROUP ? `${MAX_CMC_GROUP}+` : String(v);
}
const cmcRank = (k: string) => (k === "Land" ? 1000 : k === "Unknown" ? 2000 : parseInt(k, 10));
const cmcOrder = (a: string, b: string) => cmcRank(a) - cmcRank(b);
const listOrder = (order: string[]) => (a: string, b: string) => order.indexOf(a) - order.indexOf(b);

/** Set code in capitals ("C21"); cards with no set data are "Unknown". */
const setGroup = (card?: Card) => (card?.set ? card.set.toUpperCase() : "Unknown");
const setOrder = (a: string, b: string) => (a === "Unknown" ? 1 : 0) - (b === "Unknown" ? 1 : 0) || a.localeCompare(b);

function rarityGroup(card?: Card): string {
  return card?.rarity && RARITY_ORDER.includes(card.rarity) ? capital(card.rarity) : "Unknown";
}

/**
 * A card goes under whichever of its subtypes is most common on the board (ties: the first), so a Human Wizard sits
 * with the Wizards in a Wizards deck. Lands and cards without a subtype are grouped apart.
 */
function subtypeGroup(entries: Entry[]): (card?: Card) => string {
  const count = new Map<string, number>();
  for (const e of entries) for (const t of new Set(subtypes(e.card))) count.set(t, (count.get(t) ?? 0) + e.qty);
  return (card) => {
    const ts = subtypes(card);
    if (!ts.length) return isLand(card) ? "Land (no subtype)" : "No subtype";
    return ts.reduce((best, t) => ((count.get(t) ?? 0) > (count.get(best) ?? 0) ? t : best));
  };
}
/** Biggest subtype groups first (the deck's tribes), then by name; the catch-all groups go last. */
const subtypeOrder = (map: Map<string, Entry[]>) => (a: string, b: string) => {
  const last = (k: string) => (k === "No subtype" ? 1 : k === "Land (no subtype)" ? 2 : 0);
  const size = (k: string) => map.get(k)!.reduce((s, e) => s + e.qty, 0);
  return last(a) - last(b) || size(b) - size(a) || a.localeCompare(b);
};
