/**
 * Types for data the API returns. Shapes come from @deck-helper/core (type-only imports: nothing from core is
 * bundled into the browser), so a backend change shows up here as a type error.
 */

import type { Analysis, Block as CoreBlock, Board, Candidate, CardImages, CardSummary, Combo, ComboCard, ComboFlags, DeckView, HistoryEntry, ThemeLink, service } from "@deck-helper/core";

export type { Analysis, Board, Candidate, CardImages, Combo, ComboCard, ComboFlags, HistoryEntry, ThemeLink };

export type Card = CardSummary;
/** A block, with the live card count when it comes from the blocks endpoint. */
export type Block = CoreBlock & { count?: number };
export type Deck = DeckView;
export type { ManabaseResult, ManabaseSettings } from "@deck-helper/core";
export type FormatInfo = ReturnType<typeof service.listFormats>[number];
export type DeckSummary = Awaited<ReturnType<typeof service.listDecks>>[number];
export type BlocksResult = ReturnType<typeof service.getBlocks>;
export type CombosResult = Awaited<ReturnType<typeof service.combos>>;
export type BoardDiff = Record<string, { add: Record<string, number>; remove: Record<string, number> }>;
export type PublishPlan = ReturnType<typeof service.publishPlan> & { diff: BoardDiff | { error: string } };

export interface RecommendResult {
  candidates: Candidate[];
  warnings: string[];
  pool_size?: number;
  color_identity?: string | null;
  edhrec_header?: string | null;
  edhrec_decks?: number | null;
  edhrec_themes?: ThemeLink[];
}

// Constants and card rules the UI shares with the server come from "@deck-helper/core/shared" (it has no runtime
// imports, so it is safe to bundle); the rest of core stays type-only here.
export type TokensResult = Awaited<ReturnType<typeof service.deckTokens>>;
export type DeckToken = TokensResult["tokens"][number];
