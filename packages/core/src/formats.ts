/**
 * Deck formats and their construction rules. `id` is the Scryfall legality key (also usable in `legal:<id>` searches),
 * so a card's legality in a deck's format is `card.legalities[format.id]`.
 */

export interface Format {
  id: string;
  label: string;
  /** Uses a command zone: commanders, color identity, EDHREC data. */
  commander: boolean;
  /** Main deck size, commanders included. `exact` means min must equal the count. */
  size: { min: number; exact?: boolean };
  /** Max copies of a non-basic card across main deck + sideboard (null: no limit). */
  copies: number | null;
  /** Max sideboard size (null: no limit checked). */
  sideboard: number | null;
  /** Analysis targets: role -> [low, high]. */
  targets: Record<string, [number, number]>;
}

const COMMANDER_TARGETS: Record<string, [number, number]> = { land: [35, 38], ramp: [10, 12], draw: [10, 12], removal: [8, 12], wipe: [2, 4] };
const SIXTY_SINGLETON_TARGETS: Record<string, [number, number]> = { land: [23, 26], ramp: [4, 8], draw: [5, 8], removal: [5, 8], wipe: [1, 3] };
const CONSTRUCTED_TARGETS: Record<string, [number, number]> = { land: [20, 26] };

const cmd = (id: string, label: string, size = 100): Format => ({
  id, label, commander: true, size: { min: size, exact: true }, copies: 1, sideboard: null,
  targets: size === 100 ? COMMANDER_TARGETS : SIXTY_SINGLETON_TARGETS,
});
const con = (id: string, label: string): Format => ({ id, label, commander: false, size: { min: 60 }, copies: 4, sideboard: 15, targets: CONSTRUCTED_TARGETS });

export const FORMATS: Format[] = [
  cmd("commander", "Commander"),
  cmd("paupercommander", "Pauper Commander"),
  cmd("duel", "Duel Commander"),
  cmd("oathbreaker", "Oathbreaker", 60),
  cmd("brawl", "Brawl (Historic)"),
  cmd("standardbrawl", "Standard Brawl", 60),
  con("standard", "Standard"),
  con("pioneer", "Pioneer"),
  con("modern", "Modern"),
  con("legacy", "Legacy"),
  con("vintage", "Vintage"),
  con("pauper", "Pauper"),
  con("premodern", "Premodern"),
  con("timeless", "Timeless"),
  con("historic", "Historic"),
  con("explorer", "Explorer"),
  con("alchemy", "Alchemy"),
  con("penny", "Penny Dreadful"),
  { id: "gladiator", label: "Gladiator", commander: false, size: { min: 100 }, copies: 1, sideboard: null, targets: COMMANDER_TARGETS },
];

const BY_ID = new Map(FORMATS.map((f) => [f.id, f]));

/** Names hosts and people use for the same formats (keys are lowercased with non-letters removed). */
const ALIASES: Record<string, string> = {
  edh: "commander", cedh: "commander",
  pdh: "paupercommander", pauperedh: "paupercommander",
  duelcommander: "duel",
  historicbrawl: "brawl",
};

const key = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

/** Canonical format id for a name from a host, the CLI or a person; null when unknown. */
export function normalizeFormat(name: string | null | undefined): string | null {
  if (!name) return null;
  const k = key(name);
  if (BY_ID.has(k)) return k;
  return ALIASES[k] ?? null;
}

/** Rules for a deck's format. Unknown formats (e.g. "custom") get permissive 60-card rules with no legality check. */
export function formatRules(id: string | null | undefined): Format & { known: boolean } {
  const f = BY_ID.get(normalizeFormat(id) ?? "");
  if (f) return { ...f, known: true };
  return { id: id || "custom", label: id ? id[0].toUpperCase() + id.slice(1) : "Custom", commander: false, size: { min: 0 }, copies: null, sideboard: null, targets: {}, known: false };
}

const NUMBER_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** Copy limit for one card: basics and "any number" cards are unlimited; Seven Dwarves-style text sets its own cap. */
export function copyLimit(card: { type_line?: string | null; oracle_text?: string }, fmt: Format, legality?: string): number {
  const text = card.oracle_text ?? "";
  if ((card.type_line ?? "").includes("Basic") || /any number of cards named/i.test(text)) return Infinity;
  const m = /a deck can have up to (\w+) cards named/i.exec(text);
  if (m) return NUMBER_WORDS[m[1].toLowerCase()] ?? (Number(m[1]) || 1);
  if (legality === "restricted") return 1;
  return fmt.copies ?? Infinity;
}
