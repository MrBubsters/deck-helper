export interface CardImages {
  small?: string | null;
  normal?: string | null;
  art_crop?: string | null;
  back?: string | null;
}

export interface Card {
  scryfall_id?: string;
  images?: CardImages;
  name: string;
  mana_cost: string;
  cmc: number | null;
  type_line: string | null;
  oracle_text: string;
  power?: string | null;
  toughness?: string | null;
  colors: string[];
  color_identity: string[];
  keywords: string[];
  commander_legal: boolean;
  game_changer: boolean;
  edhrec_rank: number | null;
  usd: number | null;
  released_at?: string;
  set?: string;
  rarity?: string;
  scryfall_uri?: string;
  layout?: string;
}

export type Board = "mainboard" | "maybeboard" | "sideboard";
export const BOARDS: Board[] = ["mainboard", "maybeboard", "sideboard"];

export interface HistoryEntry {
  at: string;
  action: string;
  cards: string[];
  board: string;
  reason: string;
}

export interface Block {
  name: string;
  purpose: string;
  cards: string[];
  suggested: boolean;
  count?: number;
}

export interface BlocksResult {
  blocks: Block[];
  untagged: string[];
  card_blocks: Record<string, string[]>;
}

export interface Deck {
  slug: string;
  name: string;
  format: string;
  commanders: string[];
  moxfield_id: string | null;
  boards: Record<Board, Record<string, number>>;
  notes: string;
  sources: Record<string, string>;
  blocks: Block[];
  history: HistoryEntry[];
  card_count: number;
  cards?: Record<string, Card>;
  not_found?: string[];
}

export interface DeckSummary {
  slug: string;
  name: string;
  commanders: string[];
  cards: number;
  format: string;
  sources: Record<string, string>;
  updated?: string | null;
  commander_art?: string | null;
  color_identity?: string;
}

export interface Analysis {
  name: string;
  commanders: string[];
  color_identity: string;
  card_count: number;
  avg_cmc_nonland: number;
  curve: Record<string, number>;
  types: Record<string, number>;
  roles: Record<string, number>;
  role_gaps: Record<string, string>;
  game_changers: string[];
  est_price_usd: number;
  issues: string[];
  role_cards?: Record<string, string[]>;
}

export interface Candidate extends Partial<Card> {
  name: string;
  score: number;
  why: string[];
  in_maybeboard: boolean;
  type: string;
  roles: string[];
  synergy: number | null;
  inclusion: number | null;
  trend_zscore: number | null;
  sources: string[];
}

export interface ThemeLink {
  theme: string;
  slug: string;
  count: number;
}

export interface RecommendResult {
  candidates: Candidate[];
  warnings: string[];
  pool_size?: number;
  color_identity?: string;
  edhrec_header?: string;
  edhrec_decks?: number;
  edhrec_themes?: ThemeLink[];
}

export type BoardDiff = Record<string, { add: Record<string, number>; remove: Record<string, number> }>;

export interface PublishPlan {
  moxfield_url: string | null;
  changes_since_last_pull: BoardDiff | null;
  bulk_edit_text: string;
  instructions: string;
  diff: BoardDiff | { error: string };
}

export const ROLES = [
  "ramp", "draw", "removal", "wipe", "tutor", "counterspell", "protection", "recursion", "tokens", "sac_outlet",
] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_TARGETS: Record<string, [number, number]> = {
  land: [35, 38], ramp: [10, 12], draw: [10, 12], removal: [8, 12], wipe: [2, 4],
};

export interface ComboCard {
  name: string;
  image?: string | null;
  zones: string[];
  must_be_commander: boolean;
  state: string;
  in_deck: boolean;
}

export interface ComboFlags {
  two_card?: boolean;
  arguably_two_card?: boolean;
  speed?: number;
  lock?: boolean;
  extra_turns?: boolean;
  mass_land_denial?: boolean;
  skip_turns?: boolean;
  controls_opponents?: boolean;
  relevant?: boolean;
}

export interface Combo {
  id: string;
  url: string;
  cards: ComboCard[];
  missing: string[];
  requires: string[];
  produces: string[];
  wins: boolean;
  infinite: boolean;
  prerequisites: string[];
  steps: string[];
  mana_needed: string;
  popularity: number;
  bracket?: string;
  flags?: ComboFlags;
}

export interface CombosResult {
  deck: string;
  identity: string;
  bracket_estimate: { tag: string | null; label: string | null; game_changers?: string[]; mass_land_denial?: string[]; extra_turns?: string[]; banned?: string[] };
  included: Combo[];
  maybeboard_completes: Combo[];
  almost: Combo[];
  almost_total: number;
  almost_other_colors: number;
  source: { name: string; url: string };
}
