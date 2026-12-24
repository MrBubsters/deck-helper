/**
 * The tool registry: every deck-helper operation an agent can call, defined once.
 *
 * The MCP server publishes these tools as-is, and the in-app agent hands the same definitions to the
 * Claude API, so the two front ends can never drift apart. Each tool has a JSON Schema for its input and a
 * handler over the service layer; `callTool` validates arguments and turns known failures into error
 * results ({error, message}) instead of throwing.
 */

import { ROLES } from "./analysis.ts";
import { FORMATS } from "./formats.ts";
import { HttpError } from "./http.ts";
import { type JsonSchema, s, validate } from "./schema.ts";
import * as svc from "./service.ts";
import { DeckConflict, DeckStoreUnavailable } from "./store.ts";

export interface Tool {
  name: string;
  /** Short human title (MCP `title`). */
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** True if the tool changes a deck (the UI refreshes, and hosts may ask before running it). */
  mutates: boolean;
  /** True if the tool calls an external service (Scryfall, EDHREC, Spellbook, Archidekt). */
  network: boolean;
  run(args: any): Promise<unknown> | unknown;
}

/**
 * How to suggest blocks. Shared by the MCP server's instructions and the web agent's system prompt, so both
 * tag a deck the same way.
 */
export const BLOCK_RULES = `Blocks: the user tags cards with "blocks" (like Moxfield tags): short labels for the job a card does in the
deck. A card may carry several blocks, but that overlap is a side effect, not the aim: never make a block
broad or vague so that more cards fit in it. When asked to suggest blocks, work in this order:
1. Read the plan (notes), the commander and every card (deck_oracle), and the existing blocks (get_blocks).
2. Basic blocks first. Before thinking of any other block, go through every nonland card and put it in "draw",
   "ramp", "removal", "board wipes" or "protection" when it does that job. "removal" is for cards that answer
   one or a few chosen permanents; a card that destroys, exiles, bounces or shrinks everything (or everything of
   a kind) goes in "board wipes" and not in "removal". analyze_deck with role_cards=true gives a first list;
   check it against the oracle text.
3. Then the deck's own blocks. Start from the plan: the jobs this deck needs done ("food makers",
   "sac outlets", "tutor", "counterspell", "win con"). After that, add any other job that several of the
   remaining cards share ("tokens", "bigger").
Rules for every block:
- The name is one or two plain words. If a block needs more than two words, or an "and", to describe it, it is
  two blocks: write "sac outlets" and "fodder", not "Sacrifice outlets and fodder"; "drain" and "win con", not
  "Drain win cons". The user merges blocks later if they want to.
- Reuse the deck's existing block names and their letter case instead of a synonym; with no blocks yet, write
  names in lowercase.
- A card goes in a block only when its own text does that job. Do not aim for a number of blocks, or a number
  of blocks per card. A card with no clear job stays untagged, and so do lands that only make mana.
- The purpose is one short sentence.
- Save the blocks in one set_blocks call (they are saved as suggestions the user reviews). Keep the user's
  accepted blocks; change them with edit_block only when asked.`;

export const INSTRUCTIONS = `deck-helper: a Commander (EDH) deckbuilding engine.

Data: Scryfall (card text, legality, prices, images, Game Changers), EDHREC (synergy, inclusion %, trends,
themes, average decks, combos), Commander Spellbook (combos in a decklist, bracket estimate). Decks live in a
local store and are the source of truth; Moxfield/Archidekt are import sources and publish targets.

Rules of thumb:
- Read oracle text before recommending; recommend_cards' score is a ranking aid, not a decision.
- Respect the deck's format (get_deck: format, format_rules). Commander decks are exactly 100 cards including commanders; constructed formats (Standard, Pauper, ...) are 60+ cards, up to 4 copies, 15-card sideboard, and EDHREC data does not apply to them (use Scryfall queries). Pair every add with a cut.
- Always give a \`reason\` when adding/removing cards; the deck history is the user's audit trail.
- Put suggestions on the maybeboard unless the user asked you to change the mainboard.
- Read the deck's notes (its plan) with get_deck before suggesting changes.
- Credit Commander Spellbook when citing combos.

${BLOCK_RULES}`;

const deck = s.string("Deck slug (or a unique part of it), e.g. 'krenko-goblins'.");
const cardNames = (d: string) => s.array(s.string(), d);
const board = (d = "mainboard, maybeboard or sideboard.") => s.enum(["mainboard", "maybeboard", "sideboard"], d);
const reason = s.string("Why: recorded in the deck history (the user's audit trail).");

const tool = (t: Omit<Tool, "mutates" | "network"> & { mutates?: boolean; network?: boolean }): Tool => ({ mutates: false, network: true, ...t });

export const TOOLS: Tool[] = [
  // ---------------- cards ----------------
  tool({
    name: "card_lookup", title: "Look up cards",
    description: "Look up cards on Scryfall by exact name (fuzzy fallback). Returns oracle text, cost, type, color identity, Commander legality, Game Changer flag, EDHREC rank, USD price and image URLs. Up to 75 names per call.",
    inputSchema: s.object({ names: cardNames("Card names.") }, ["names"]),
    run: (a) => svc.cards(a.names),
  }),
  tool({
    name: "card_search", title: "Search cards",
    description: `Scryfall search with full Scryfall syntax (e.g. 'o:"whenever a creature you control dies" id<=BR legal:commander'). Ordered by EDHREC rank by default so the most-played matches come first.`,
    inputSchema: s.object({ query: s.string("Scryfall query."), limit: s.integer("Max results.", { default: 50, minimum: 1, maximum: 175 }), order: s.string("Scryfall sort order.", { default: "edhrec" }) }, ["query"]),
    run: async (a) => ({ cards: await svc.search(a.query, a.limit, a.order) }),
  }),

  // ---------------- decks ----------------
  tool({
    name: "list_decks", title: "List decks", network: false,
    description: "List all local decks with slug, name, commanders, card count and linked sources.",
    inputSchema: s.object({}),
    run: async () => ({ decks: await svc.listDecks() }),
  }),
  tool({
    name: "get_deck", title: "Read a deck",
    description: "Read a deck: name, commanders, notes (the deck's plan), boards (mainboard/maybeboard/sideboard as {card: qty}), blocks and recent history. with_cards=true also returns Scryfall data for every card.",
    inputSchema: s.object({ deck, with_cards: s.boolean("Include Scryfall data for every card.", { default: false }), history: s.integer("How many history entries.", { default: 10, minimum: 0 }) }, ["deck"]),
    run: (a) => svc.getDeck(a.deck, { with_cards: a.with_cards, history: a.history }),
  }),
  tool({
    name: "deck_text", title: "Deck as text", network: false,
    description: "The deck as plain text in the format Moxfield, Archidekt, ManaBox and Arena all accept. tags=true appends accepted blocks as Moxfield ` #Tag` suffixes.",
    inputSchema: s.object({ deck, include_maybe: s.boolean("Include the maybeboard.", { default: true }), tags: s.boolean("Append blocks as #tags.", { default: false }) }, ["deck"]),
    run: async (a) => ({ text: await svc.deckText(a.deck, { include_maybe: a.include_maybe, tags: a.tags }) }),
  }),
  tool({
    name: "create_deck", title: "Create a deck", mutates: true,
    description: "Create a new deck (Commander by default; set `format` for Standard, Pauper, Modern, Brawl, ...). `notes` is the plan (win conditions, synergies, bracket/budget) and should always be filled in. from_average=true seeds a Commander deck with EDHREC's average list as a skeleton.",
    inputSchema: s.object({ name: s.string("Deck name."), format: s.enum([...FORMATS.map((f) => f.id), "custom"], "Format (default commander)."), commanders: cardNames("Commander(s); two for partners/backgrounds."), notes: s.string("The plan."), from_average: s.boolean("Seed with EDHREC's average deck.", { default: false }), force: s.boolean("Overwrite an existing deck with the same slug.", { default: false }) }, ["name"]),
    run: (a) => svc.createDeck(a.name, { format: a.format, commanders: a.commanders, notes: a.notes, from_average: a.from_average, force: a.force }),
  }),
  tool({
    name: "duplicate_deck", title: "Duplicate a deck", mutates: true, network: false,
    description: "Copy a deck (boards, commanders, format, notes, blocks, cover) under a new name, e.g. to try a variant without touching the original. The copy is not linked to the original's Moxfield/Archidekt source. Default name '<name> (copy)'.",
    inputSchema: s.object({ deck, name: s.string("Name for the copy.") }, ["deck"]),
    run: (a) => svc.duplicateDeck(a.deck, { name: a.name }),
  }),
  tool({
    name: "rename_deck", title: "Rename a deck", mutates: true, network: false,
    description: "Rename a deck. Its slug follows the new name (e.g. 'jane-copy' renamed 'Arna' becomes 'arna', or 'arna-2' if taken); the result gives the new slug, use it from then on.",
    inputSchema: s.object({ deck, name: s.string("New name.") }, ["deck", "name"]),
    run: (a) => svc.renameDeck(a.deck, a.name),
  }),
  tool({
    name: "import_deck_text", title: "Import pasted list", mutates: true, network: false,
    description: "Import a deck from pasted text (Moxfield/MTGO/Arena formats; 'Commander', 'Deck', 'Sideboard', 'Maybeboard' headers; Moxfield #tags and Archidekt [categories] become blocks). Pass the deck's Moxfield URL as source_url to link it for later publishing.",
    inputSchema: s.object({ text: s.string("The decklist."), name: s.string("Deck name."), format: s.enum([...FORMATS.map((f) => f.id), "custom"], "Format (default commander)."), commanders: cardNames("Commander(s), if the list has no Commander section."), source_url: s.string("Where the list came from."), force: s.boolean("Overwrite an existing deck.", { default: false }) }, ["text", "name"]),
    run: (a) => svc.importText(a.text, a.name, { format: a.format, commanders: a.commanders, source_url: a.source_url, force: a.force }),
  }),
  tool({
    name: "import_deck_url", title: "Import from URL", mutates: true,
    description: "Import a deck from a host URL. Archidekt URLs work directly. Moxfield URLs work only with an approved User-Agent configured; otherwise ask the user to export as text and use import_deck_text.",
    inputSchema: s.object({ url: s.string("Archidekt or Moxfield deck URL."), name: s.string("Override the deck name."), force: s.boolean("Overwrite an existing deck.", { default: false }) }, ["url"]),
    run: (a) => svc.importUrl(a.url, { name: a.name, force: a.force }),
  }),
  tool({
    name: "add_cards", title: "Add cards", mutates: true,
    description: "Add cards (names resolved through Scryfall; unknown names come back in not_found). board is mainboard, maybeboard or sideboard. Always give a reason.",
    inputSchema: s.object({ deck, names: cardNames("Cards to add (one copy each; repeat a name for more copies)."), board: board(), reason }, ["deck", "names"]),
    run: (a) => svc.addCards(a.deck, a.names, { board: a.board, reason: a.reason }),
  }),
  tool({
    name: "remove_cards", title: "Remove cards", mutates: true, network: false,
    description: "Remove one copy of each named card from a board. Always give a reason.",
    inputSchema: s.object({ deck, names: cardNames("Cards to remove."), board: board(), reason }, ["deck", "names"]),
    run: (a) => svc.removeCards(a.deck, a.names, { board: a.board, reason: a.reason }),
  }),
  tool({
    name: "move_cards", title: "Move cards", mutates: true, network: false,
    description: "Move cards between boards (e.g. promote from maybeboard to mainboard).",
    inputSchema: s.object({ deck, names: cardNames("Cards to move."), src: board("From (default maybeboard)."), dst: board("To (default mainboard)."), reason }, ["deck", "names"]),
    run: (a) => svc.moveCards(a.deck, a.names, { src: a.src, dst: a.dst, reason: a.reason }),
  }),
  tool({
    name: "set_commanders", title: "Set commanders", mutates: true,
    description: "Set the deck's commander(s) (partners/backgrounds: pass both). Cards already in the 99 move into the command zone; replaced commanders go back to the 99.",
    inputSchema: s.object({ deck, commanders: cardNames("One or two commanders.") }, ["deck", "commanders"]),
    run: (a) => svc.setCommanders(a.deck, a.commanders),
  }),
  tool({
    name: "set_format", title: "Set format", mutates: true, network: false,
    description: "Change a deck's format. Moving to a non-commander format puts the commanders into the main deck.",
    inputSchema: s.object({ deck, format: s.enum([...FORMATS.map((f) => f.id), "custom"], "Format id.") }, ["deck", "format"]),
    run: (a) => svc.setFormat(a.deck, a.format),
  }),
  tool({
    name: "set_cover", title: "Set cover art", mutates: true,
    description: "Choose the deck's cover art (sidebar thumbnail and header banner): `card` uses that card's art (it must be in the deck), `url` links an image, neither resets to the default (commander art, or the most-played nonland card).",
    inputSchema: s.object({ deck, card: s.string("Card in the deck whose art to use."), url: s.string("http(s) image URL.") }, ["deck"]),
    run: (a) => svc.setCover(a.deck, a.card || a.url ? { card: a.card, url: a.url } : null),
  }),
  tool({
    name: "set_notes", title: "Set the plan", mutates: true, network: false,
    description: "Set or append to the deck's notes: its plan, win conditions, constraints. Agents read this before suggesting.",
    inputSchema: s.object({ deck, text: s.string("Notes text."), append: s.boolean("Append instead of replacing.", { default: false }) }, ["deck", "text"]),
    run: (a) => svc.setNotes(a.deck, a.text, a.append),
  }),
  tool({
    name: "deck_history", title: "Deck history", network: false,
    description: "Recent changes to the deck with reasons.",
    inputSchema: s.object({ deck, n: s.integer("How many entries.", { default: 20, minimum: 1 }) }, ["deck"]),
    run: async (a) => ({ history: await svc.history(a.deck, a.n) }),
  }),
  tool({
    name: "analyze_deck", title: "Analyze deck",
    description: "Deck health: card count, curve (also split by card color in curve_colors, where a multicolor card counts under each of its colors), mana (colored cost symbols and land sources per color), type counts, role counts (ramp/draw/removal/wipe/...), role gaps vs. typical Commander targets, Game Changers, estimated price, legality/color-identity/singleton issues. role_cards=true lists which cards fill each role (useful for choosing cuts).",
    inputSchema: s.object({ deck, role_cards: s.boolean("List the cards in each role.", { default: false }) }, ["deck"]),
    run: (a) => svc.analyze(a.deck, a.role_cards),
  }),

  tool({
    name: "deck_tokens", title: "Tokens the deck makes", network: true,
    description: "The tokens and emblems the deck's cards can make (Scryfall related cards): name, type, power/toughness, rules text and `from`, the deck cards that make each. Use it to tell the user which tokens to bring, or to judge token synergies. maybe=true also covers the maybeboard.",
    inputSchema: s.object({ deck, maybe: s.boolean("Include the maybeboard.", { default: false }) }, ["deck"]),
    run: (a) => svc.deckTokens(a.deck, { maybe: a.maybe }),
  }),
  tool({
    name: "manabase_analysis", title: "Mana base analysis", network: true,
    description: "Monte Carlo color analysis of the deck's mana: per spell, cast_rate (share of games it is castable on the turn equal to its mana value) and avg_delay (turns late, through turn 15); per color, land sources and cast rate (deck and color averages weighted by mana value); rating (strong: <=0.4 delay and >=87%; needs work: >0.6 delay or <80%); variants: swapping one spell for a colorless land or a basic of each color; cost_reducers: cards that are probably cheaper in practice (set a discount with set_manabase_settings). Counts lands (fetches by what they can find), mana rocks/dorks (dorks survive 50%, rocks 75%) and land-search ramp; treats lands as untapped and judges each spell alone. Uses the deck's saved settings unless overridden. Use it to pick land swaps or flag spells that are hard to cast on curve.",
    inputSchema: s.object({
      deck, sims: s.integer("Simulated games.", { default: 8000, minimum: 200, maximum: 50000 }), variants: s.boolean("Simulate land-swap variants.", { default: true }),
      free_mulligan: s.boolean("Override the free mulligan."),
    }, ["deck"]),
    run: (a) => svc.manabase(a.deck, { sims: a.sims, variants: a.variants, free_mulligan: a.free_mulligan }),
  }),
  tool({
    name: "set_manabase_settings", title: "Mana analysis settings", mutates: true, network: false,
    description: "Save mana base analysis settings on the deck: discounts (generic mana off a card's cost when it is reliably cheaper, e.g. {\"The Great Henge\": 4}; 0 removes), ignore (cards to leave out), free_mulligan. Merged with existing settings unless clear=true.",
    inputSchema: s.object({
      deck, discounts: s.map(s.integer(undefined, { minimum: 0, maximum: 20 }), "Card name -> generic mana off (0 removes)."), ignore: s.array(s.string(), "Cards to leave out (replaces the list)."),
      free_mulligan: s.boolean(), clear: s.boolean("Start from empty settings.", { default: false }),
    }, ["deck"]),
    run: (a) => svc.setManabaseSettings(a.deck, a),
  }),

  // ---------------- blocks ----------------
  tool({
    name: "deck_oracle", title: "Read every card",
    description: "Every card in the deck (commanders + mainboard) as one compact line each: qty, name, cost, type, oracle text. Use this to read a whole list at once (e.g. before proposing blocks); much smaller than get_deck(with_cards=true).",
    inputSchema: s.object({ deck }, ["deck"]),
    run: (a) => svc.deckOracle(a.deck),
  }),
  tool({
    name: "get_blocks", title: "Read blocks", network: false,
    description: "The deck's blocks: overlapping groups of cards that each achieve one goal feeding the overall strategy (like Moxfield tags). Returns each block's name, purpose, cards and whether it is still a suggestion, plus the cards that belong to no block.",
    inputSchema: s.object({ deck }, ["deck"]),
    run: (a) => svc.getBlocks(a.deck),
  }),
  tool({
    name: "set_blocks", title: "Write blocks", mutates: true, network: false,
    description: "Write several blocks in one call. Each block: {name: one or two plain words for the job its cards do (split a longer name into two blocks), purpose: one short sentence, cards: [card names in the deck]}. Sort cards into draw, ramp, removal, board wipes (kept apart from removal) and protection before adding the deck's own blocks. A card may be in several blocks, but only where its own text does that job. By default these are saved as suggestions the user reviews, replacing earlier suggestions; accepted blocks are never overwritten (their names come back in `conflicts`; use edit_block to change them).",
    inputSchema: s.object({
      deck,
      blocks: s.array(s.object({ name: s.string(), purpose: s.string(), cards: s.array(s.string()) }, ["name", "purpose", "cards"]), "The blocks."),
      suggested: s.boolean("Save as suggestions for the user to review.", { default: true }),
      replace_suggested: s.boolean("Drop earlier suggestions first.", { default: true }),
    }, ["deck", "blocks"]),
    run: (a) => svc.setBlocks(a.deck, a.blocks, { suggested: a.suggested, replace_suggested: a.replace_suggested }),
  }),
  tool({
    name: "edit_block", title: "Edit a block", mutates: true, network: false,
    description: "Change one block: purpose, rename, add/remove cards, or accept=true to accept a suggestion. Creates the block (accepted) if no block has that name.",
    inputSchema: s.object({ deck, name: s.string("Block name."), purpose: s.string(), rename: s.string("New name."), add: cardNames("Cards to add."), remove: cardNames("Cards to remove."), accept: s.boolean("Accept (true) or mark as a suggestion (false).") }, ["deck", "name"]),
    run: (a) => svc.editBlock(a.deck, a.name, { purpose: a.purpose, rename: a.rename, add: a.add, remove: a.remove, accept: a.accept }),
  }),
  tool({
    name: "delete_block", title: "Delete a block", mutates: true, network: false,
    description: "Delete a block (the cards stay in the deck).",
    inputSchema: s.object({ deck, name: s.string("Block name.") }, ["deck", "name"]),
    run: (a) => svc.deleteBlock(a.deck, a.name),
  }),

  // ---------------- combos ----------------
  tool({
    name: "find_combos", title: "Find combos",
    description: "Combos in the deck from Commander Spellbook (commanders + mainboard): every combo whose pieces are all present, with what it produces (e.g. infinite mana, each opponent loses), step-by-step instructions, prerequisites and power flags (two_card, lock, extra_turns, mass_land_denial); combos one card away (`almost`, most popular first); `maybeboard_completes`: near-misses completed by cards already on the maybeboard; and Spellbook's bracket estimate (null outside commander-style formats). Use it to spot accidental combos that push a deck above its intended power level, or to suggest combo pieces. Credit Commander Spellbook when citing it.",
    inputSchema: s.object({ deck, almost_limit: s.integer("Max near-misses.", { default: 20, minimum: 0 }) }, ["deck"]),
    run: (a) => svc.combos(a.deck, a.almost_limit ?? 20),
  }),
  tool({
    name: "deck_bracket", title: "Commander bracket",
    description: "The Commander bracket the deck's contents put it in, by the Commander Brackets rules of 2026-12-14 (1 Exhibition, 2 Battlecruiser, 3 Clash, 4 High-Power, 5 Unlimited): the lowest bracket that allows its Game Changers (and how many are Permanent Fast Mana), two-card combos, extra turn cards and mass land denial, with the reasons and cards behind it. Brackets 1 and 2 have the same limits, so the lowest answer is 2. `complete` false means Commander Spellbook could not be reached and only Game Changers were counted. `bracket` is null outside commander-style formats. Brackets describe expectations: intent and the table decide, this only says what the cards allow.",
    inputSchema: s.object({ deck }, ["deck"]),
    run: (a) => svc.bracket(a.deck),
  }),

  // ---------------- recommendations ----------------
  tool({
    name: "recommend_cards", title: "Recommend cards",
    description: "Ranked card candidates from EDHREC + Scryfall. Give `deck` (uses its commanders, excludes cards it has) or `commanders`, or `colors` + `themes` when there is no commander yet. Filters: themes (EDHREC theme slugs), queries (Scryfall syntax), roles, types (Creature, Instant, ...), text (words on oracle text: 'a|b' for either, 'a.*b' for a then b; no other regex syntax), max_usd, no_game_changers, new_only / since (YYYY-MM-DD) for recent cards. score = synergy + 0.6*inclusion + 0.15/theme page + bonus if new/trending; `why` explains each score. High synergy with low inclusion = niche card for this commander; read those closely.",
    inputSchema: s.object({
      deck: s.string("Deck slug."), format: s.string("Format id when there is no deck (default commander)."), commanders: cardNames("Commander(s) when there is no deck."), colors: s.string("Color identity when there is no commander, e.g. 'WB'."),
      themes: s.array(s.string(), "EDHREC theme slugs, e.g. 'aristocrats'."), queries: s.array(s.string(), "Scryfall queries."),
      roles: s.array(s.enum(ROLES), "Role filter."), types: s.array(s.string(), "Type-line filter, e.g. 'Creature'."),
      text: s.string("Words that must appear in the oracle text or type line, ignoring case. 'a|b' = either; 'a.*b' = a then b (e.g. 'dies|sacrifice', 'whenever.*token'). Other regex syntax is refused."), max_usd: s.number("Max price in USD."), no_game_changers: s.boolean(),
      new_only: s.boolean("Only EDHREC new cards."), since: s.string("Only cards released on/after YYYY-MM-DD."),
      include_lands: s.boolean("Include lands.", { default: true }), budget_page: s.enum(["budget", "expensive"], "EDHREC budget variant."),
      limit: s.integer("Max candidates.", { default: 40, minimum: 1, maximum: 200 }), with_text: s.boolean("Include oracle text.", { default: true }),
    }),
    run: (a) => svc.recommendCards({ ...a, limit: a.limit ?? 40 }),
  }),
  tool({
    name: "find_commanders", title: "Find commanders",
    description: "Find commanders for a mechanic or theme: EDHREC top/new commanders for a theme slug plus a Scryfall oracle-text search (text is a Scryfall fragment, e.g. 'o:sacrifice o:token'; colors like 'BR').",
    inputSchema: s.object({ text: s.string("Scryfall query fragment."), colors: s.string("Color identity limit, e.g. 'BR'."), theme: s.string("EDHREC theme slug."), limit: s.integer("Max results.", { default: 25, minimum: 1 }) }),
    run: (a) => svc.findCommanders(a),
  }),

  // ---------------- EDHREC ----------------
  tool({
    name: "edhrec_commander", title: "EDHREC commander page",
    description: "EDHREC commander page: themes available for this commander and its card lists (high synergy, top cards, new cards, by type). budget is 'budget' or 'expensive'.",
    inputSchema: s.object({ commanders: cardNames("Commander(s)."), theme: s.string("Theme slug."), budget: s.enum(["budget", "expensive"]), per_list: s.integer("Cards per list.", { default: 15, minimum: 1 }) }, ["commanders"]),
    run: (a) => svc.edhrecCommander(a.commanders, { theme: a.theme, budget: a.budget, per_list: a.per_list }),
  }),
  tool({
    name: "edhrec_theme", title: "EDHREC theme page",
    description: "EDHREC theme page (e.g. 'aristocrats'), optionally for one color identity (e.g. 'WB').",
    inputSchema: s.object({ slug: s.string("Theme slug."), colors: s.string("Color identity, e.g. 'WB'."), per_list: s.integer("Cards per list.", { default: 20, minimum: 1 }) }, ["slug"]),
    run: (a) => svc.edhrecTheme(a.slug, { colors: a.colors, per_list: a.per_list }),
  }),
  tool({
    name: "edhrec_themes", title: "EDHREC themes",
    description: "All EDHREC theme slugs with deck counts.",
    inputSchema: s.object({ limit: s.integer("Max themes.", { default: 500, minimum: 1 }) }),
    run: async (a) => ({ themes: await svc.edhrecThemes(a.limit) }),
  }),
  tool({
    name: "edhrec_average_deck", title: "EDHREC average deck",
    description: "EDHREC's average decklist for a commander.",
    inputSchema: s.object({ commanders: cardNames("Commander(s)."), budget: s.enum(["budget", "expensive"]) }, ["commanders"]),
    run: (a) => svc.edhrecAverage(a.commanders, a.budget),
  }),
  tool({
    name: "edhrec_combos", title: "EDHREC popular combos",
    description: "Popular combos for the commander (cards, results, how many decks run them).",
    inputSchema: s.object({ commanders: cardNames("Commander(s)."), limit: s.integer("Max combos.", { default: 20, minimum: 1 }) }, ["commanders"]),
    run: async (a) => ({ combos: await svc.edhrecCombos(a.commanders, a.limit) }),
  }),

  // ---------------- publishing ----------------
  tool({
    name: "publish_plan", title: "Publish plan", network: false,
    description: "What to paste into Moxfield's Bulk Edit (or any host's text import) plus the changes since the last sync. Hosts have no supported write APIs; the user (or a browser tool in their session) does the paste.",
    inputSchema: s.object({ deck }, ["deck"]),
    run: (a) => svc.publishPlan(a.deck),
  }),
  tool({
    name: "mark_synced", title: "Mark synced", mutates: true, network: false,
    description: "Record that the host now matches the local deck, so future diffs are relative to this state.",
    inputSchema: s.object({ deck }, ["deck"]),
    run: (a) => svc.markSynced(a.deck),
  }),
  tool({
    name: "link_source", title: "Link host URL", mutates: true, network: false,
    description: "Link a deck to its Moxfield/Archidekt URL.",
    inputSchema: s.object({ deck, url: s.string("Deck URL on Moxfield or Archidekt.") }, ["deck", "url"]),
    run: (a) => svc.linkSource(a.deck, a.url),
  }),
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export interface ToolResult {
  ok: boolean;
  /** The tool's result, or {error, message, ...} when ok is false. */
  data: unknown;
}

/** Validate and run a tool. Known failures come back as {ok: false, data: {error, message}}; bugs still throw. */
export async function callTool(name: string, args: unknown): Promise<ToolResult> {
  const t = TOOLS_BY_NAME.get(name);
  if (!t) return { ok: false, data: { error: "unknown_tool", message: `No tool named '${name}'` } };
  const { value, errors } = validate(t.inputSchema, args ?? {}, "arguments");
  if (errors.length) return { ok: false, data: { error: "invalid_arguments", message: errors.join("; ") } };
  try {
    return { ok: true, data: await t.run(value) };
  } catch (e) {
    if (e instanceof svc.NotFound) return { ok: false, data: { error: "not_found", message: e.message } };
    if (e instanceof svc.BadRequest) return { ok: false, data: { error: "bad_request", message: e.message } };
    if (e instanceof DeckConflict) return { ok: false, data: { error: "conflict", message: `${e.message}. Nothing was changed; run the tool again.` } };
    if (e instanceof DeckStoreUnavailable) return { ok: false, data: { error: "store_unavailable", message: e.message } };
    if (e instanceof HttpError) return { ok: false, data: { error: "upstream_http", status: e.status, url: e.url } };
    if (e instanceof TypeError && /fetch failed/i.test(e.message)) return { ok: false, data: { error: "network", message: "Could not reach an external service (offline?)" } };
    throw e;
  }
}
