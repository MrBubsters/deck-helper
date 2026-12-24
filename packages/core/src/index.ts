/**
 * @deck-helper/core: card data clients and the local deck store. No runtime dependencies (Node >= 22.18
 * runs these .ts files directly; node:sqlite backs the HTTP cache).
 */

export { config, paths, redactUrl, DECK_SCHEMA, REPO_ROOT } from "./config.ts";
export { DeckConflict, DeckStoreUnavailable, FileStore, NoDeckStore,closeDeckStore, copyStore, coverType, deckStore, openStore, safeCoverName, setDefaultStore, withStore } from "./store.ts";
export type { DeckStore, PutOptions, StoredDeck } from "./store.ts";
export { HttpError, cache, getJson, requestJson, stableStringify } from "./http.ts";
export { BOARDS, Deck, DeckNotFound, byCodepoint, diffBoards, slugify, splitTags } from "./deck.ts";
export type { Block, Board, BoardMap, Cover, DeckFile, DeckJson, HistoryEntry, ManabaseSettings } from "./deck.ts";
export type { Analysis } from "./analysis.ts";
export type { Candidate, RecommendRequest } from "./recommend.ts";
export type { DeckView, BlockSpec } from "./service.ts";
export type { CardImages, CardSummary } from "./scryfall.ts";
export type { Combo, ComboCard, ComboFlags, BracketEstimate } from "./spellbook.ts";
export type { EdhrecCard, EdhrecCardMerged, EdhrecPage, ThemeLink } from "./edhrec.ts";

export * as scryfall from "./scryfall.ts";
export * as edhrec from "./edhrec.ts";
export * as spellbook from "./spellbook.ts";
export * as brackets from "./brackets.ts";
export type { BracketResult, BracketReason } from "./brackets.ts";
export * as archidekt from "./archidekt.ts";
export * as moxfield from "./moxfield.ts";
export * as analysis from "./analysis.ts";
export * as formats from "./formats.ts";
export * as manabase from "./manabase.ts";
export type { ManabaseResult, SpellResult as ManabaseSpell, Variant as ManabaseVariant } from "./manabase.ts";
export { FORMATS, formatRules, normalizeFormat } from "./formats.ts";
export type { Format } from "./formats.ts";
export * as recommend from "./recommend.ts";
export * as service from "./service.ts";
export { NotFound, BadRequest } from "./service.ts";
export { TOOLS, TOOLS_BY_NAME, INSTRUCTIONS, BLOCK_RULES, callTool } from "./tools.ts";
export type { Tool, ToolResult } from "./tools.ts";
export { s as schema, validate } from "./schema.ts";
export type { JsonSchema } from "./schema.ts";
