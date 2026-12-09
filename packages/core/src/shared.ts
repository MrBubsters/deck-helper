/**
 * Card rules shared by the server and the web UI. This module has no runtime imports, so the browser can bundle it
 * (import it as "@deck-helper/core/shared"); keep it that way. Everything here is also exported from the main entry.
 */

/** Match key for a card name: case-insensitive, and a double-faced card matches by its front face. */
export const nameKey = (name: string) => name.split(" // ")[0].trim().toLowerCase();

const TYPE_ORDER = ["Land", "Creature", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment"];
/** A card's main type for counting and grouping (front face). Lands always count as Land, even artifact lands and land creatures. */
export function primaryType(card: { type_line?: string | null } | null | undefined): string {
  const tl = (card?.type_line ?? "").split("//")[0];
  return TYPE_ORDER.find((t) => tl.includes(t)) ?? "Other";
}

/** Role tags: regex heuristics on oracle text, good for counting, not for judging a card (analysis.roles applies them). */
export const ROLE_PATTERNS: Record<string, string[]> = {
  ramp: [
    String.raw`add \{`, "add (one|two|three) mana", String.raw`search your library for (a|up to \w+) .*land.* onto the battlefield`,
    String.raw`put (a|up to \w+) .*land cards? .*onto the battlefield`, String.raw`create (a|\w+) treasure`,
    "you may play an additional land",
  ],
  draw: [String.raw`draw (a|two|three|four|x|that many) cards?`, "draws? cards? equal", "investigate", "exile the top .* you may play", "connive"],
  removal: [
    "destroy target", "exile target (?!.*from (a|your) graveyard)", String.raw`deals? .* damage to (any target|target creature|target planeswalker)`,
    String.raw`target (creature|permanent) gets -\d+/-\d+`, "return target (nonland )?(creature|permanent).* to its owner's hand",
    "fights? target", "target player sacrifices", "each opponent sacrifices",
  ],
  counterspell: ["counter target"],
  wipe: ["destroy all", "exile all", "all creatures get -", "each creature deals? .*damage to itself",
    String.raw`deals? \d+ damage to each creature`, "return all (nonland )?(creatures|permanents)"],
  tutor: [String.raw`search your library for (a|an|up to \w+) (?!basic)(?!.*\bland\b)`],
  protection: ["(gains?|have|has) (hexproof|indestructible|shroud|protection)", "phases? out"],
  recursion: ["return .* from your graveyard to (your hand|the battlefield)", "from your graveyard onto the battlefield"],
  tokens: ["create .* tokens?"],
  sac_outlet: [String.raw`sacrifice (a|another) (creature|permanent|artifact)\s*:`],
};
export const ROLES = Object.keys(ROLE_PATTERNS);

/** Rough Commander targets for a typical 99 (other formats: formats.ts). Agents should adjust to the deck's plan. */
export const TARGETS: Record<string, [number, number]> = { land: [35, 38], ramp: [10, 12], draw: [10, 12], removal: [8, 12], wipe: [2, 4] };
