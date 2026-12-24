/**
 * Commander Brackets: which bracket a deck's contents put it in.
 *
 * The rules are the Commander Brackets beta as updated on 2026-12-14
 * (https://magic.wizards.com/en/news/announcements/commander-brackets-beta-update-december-14-2026):
 *   1 Exhibition    no Game Changers, two-card combos, mass land denial or multiple extra turns; theme over power
 *   2 Battlecruiser the same limits as 1
 *   3 Clash         up to 3 Game Changers, none of them Permanent Fast Mana; otherwise the limits of 2
 *   4 High-Power    up to 6 Game Changers, up to 3 of them Permanent Fast Mana; combos and extra turns allowed;
 *                   no mass land denial
 *   5 Unlimited     no restrictions
 * Brackets describe expectations, and intent decides between them: this is the lowest bracket the cards allow,
 * not a verdict. Bracket 1 differs from 2 only by intent, so the lowest answer here is 2.
 *
 * Which cards are Game Changers comes from Scryfall (it follows the official list). Their categories do not, so
 * the Permanent Fast Mana category is listed here: update it, and BRACKETS_UPDATED, when Wizards changes the list.
 */

export const BRACKETS_UPDATED = "2026-12-14";

export const BRACKET_NAMES: Record<number, string> = { 1: "Exhibition", 2: "Battlecruiser", 3: "Clash", 4: "High-Power", 5: "Unlimited" };

/** Game Changers in the Permanent Fast Mana category. */
export const FAST_MANA_GAME_CHANGERS = [
  "Ancient Tomb", "Chrome Mox", "Gaea's Cradle", "Gemstone Caverns", "Grim Monolith", "Lion's Eye Diamond",
  "Mana Vault", "Mishra's Workshop", "Mox Amber", "Mox Diamond", "Mox Opal", "Serra's Sanctum",
];
const FAST_MANA = new Set(FAST_MANA_GAME_CHANGERS.map((n) => n.toLowerCase()));

export const MAX_GAME_CHANGERS: Record<number, number> = { 3: 3, 4: 6 };
export const MAX_FAST_MANA = 3;

export interface BracketInput {
  /** The deck's Game Changers (commanders included). */
  game_changers: string[];
  /** Two-card combos in the deck, as the cards of each; null when combos could not be checked. */
  two_card_combos: string[][] | null;
  /** Cards that take extra turns; null when not checked. */
  extra_turns: string[] | null;
  /** Cards that deny lands en masse; null when not checked. */
  mass_land_denial: string[] | null;
}

export interface BracketReason {
  /** The bracket this pushes the deck to, at least. */
  bracket: number;
  text: string;
  /** The cards behind it; for combos, each entry is one combo ("A + B"). */
  cards: string[];
}

export interface BracketResult {
  bracket: number;
  name: string;
  /** What puts the deck above bracket 2, strongest first. */
  reasons: BracketReason[];
  game_changers: string[];
  fast_mana: string[];
  two_card_combos: string[][];
  extra_turns: string[];
  mass_land_denial: string[];
  /** False when combos, extra turns and mass land denial could not be checked: the bracket may be higher. */
  complete: boolean;
  updated: string;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The lowest bracket whose expectations the deck's contents meet. */
export function bracketFor(input: BracketInput): BracketResult {
  const gameChangers = [...input.game_changers];
  const fastMana = gameChangers.filter((n) => FAST_MANA.has(n.toLowerCase()));
  const combos = input.two_card_combos ?? [];
  const extraTurns = input.extra_turns ?? [];
  const landDenial = input.mass_land_denial ?? [];
  const reasons: BracketReason[] = [];
  const push = (bracket: number, text: string, cards: string[]) => reasons.push({ bracket, text, cards });

  if (landDenial.length) push(5, `${count(landDenial.length, "mass land denial card")} (allowed only in bracket 5)`, landDenial);
  if (gameChangers.length > MAX_GAME_CHANGERS[4]) push(5, `${gameChangers.length} Game Changers (bracket 4 allows ${MAX_GAME_CHANGERS[4]})`, gameChangers);
  else if (gameChangers.length > MAX_GAME_CHANGERS[3]) push(4, `${gameChangers.length} Game Changers (bracket 3 allows ${MAX_GAME_CHANGERS[3]})`, gameChangers);
  else if (gameChangers.length) push(3, `${count(gameChangers.length, "Game Changer")} (brackets 1 and 2 allow none)`, gameChangers);
  if (fastMana.length > MAX_FAST_MANA) push(5, `${fastMana.length} fast mana Game Changers (bracket 4 allows ${MAX_FAST_MANA})`, fastMana);
  else if (fastMana.length) push(4, `${count(fastMana.length, "fast mana Game Changer")} (not allowed below bracket 4)`, fastMana);
  if (combos.length) push(4, `${count(combos.length, "two-card combo")} (not allowed below bracket 4)`, combos.map((c) => c.join(" + ")));
  if (extraTurns.length > 1) push(4, `${extraTurns.length} extra turn cards (below bracket 4, expect no more than one)`, extraTurns);

  reasons.sort((a, b) => b.bracket - a.bracket);
  const bracket = Math.max(2, ...reasons.map((r) => r.bracket));
  return {
    bracket, name: BRACKET_NAMES[bracket], reasons,
    game_changers: gameChangers, fast_mana: fastMana, two_card_combos: combos, extra_turns: extraTurns, mass_land_denial: landDenial,
    complete: input.two_card_combos !== null && input.extra_turns !== null && input.mass_land_denial !== null,
    updated: BRACKETS_UPDATED,
  };
}
