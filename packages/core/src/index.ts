/**
 * @deck-helper/core: card data clients and the local deck store. No runtime dependencies (Node >= 22.18
 * runs these .ts files directly; node:sqlite backs the HTTP cache).
 */

export { config, paths, DECK_SCHEMA, REPO_ROOT } from "./config.ts";
export { HttpError, cache, getJson, requestJson, stableStringify } from "./http.ts";
export { BOARDS, Deck, DeckNotFound, byCodepoint, diffBoards, slugify, splitTags } from "./deck.ts";
export type { Block, Board, BoardMap, DeckJson, HistoryEntry } from "./deck.ts";
export type { CardImages, CardSummary } from "./scryfall.ts";
export type { Combo, ComboCard, ComboFlags, BracketEstimate } from "./spellbook.ts";
export type { EdhrecCard, EdhrecCardMerged, EdhrecPage, ThemeLink } from "./edhrec.ts";

export * as scryfall from "./scryfall.ts";
export * as edhrec from "./edhrec.ts";
export * as spellbook from "./spellbook.ts";
export * as archidekt from "./archidekt.ts";
export * as moxfield from "./moxfield.ts";
