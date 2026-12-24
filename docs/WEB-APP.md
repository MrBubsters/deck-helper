# A tour of the web app

What each part of the deck-helper web app does. To install and start it, see
[GETTING-STARTED.md](GETTING-STARTED.md).

The screenshots show a Krenko, Mob Boss deck seeded from EDHREC's average list.

## The layout

![A deck open on the Cards tab](images/web-cards.webp)

- **Sidebar (left).** Your decks, each with its cover art, color identity and a ring showing its card count.
  **New / Import** creates a deck or brings one in. The `«` button collapses the sidebar.
- **Header (top).** The commander (click the card for details), the format menu, the deck's name (click it to
  rename), the card count against the format's size, the estimated price and the number of blocks. **The plan** is
  the deck's strategy in your own words; **Edit plan** changes it. The agent reads the plan before it suggests
  anything, so it is worth writing. (The Recommend tab does not read it: see [Recommend](#recommend).) **Cover**
  changes the deck's cover art.
- **Tabs.** Cards, Blocks, Recommend, Analyze and Combos, plus Scan, History and Publish under **More**.
- **Buttons on the right of the tab bar.** **Playtest**, **Agent**, duplicate the deck, delete the deck.

## Cards

The deck itself: the main deck, the maybeboard and the sideboard.

- **Add a card:** type in the box, pick from the suggestions and press Enter. The menu next to it chooses the
  board the card goes to.
- **Views:** **Art** shows the cards, **Text** is a compact multi-column list of names and mana costs, **List** is
  a table. The **Size** slider scales the view.
- **Group** by type, block, mana value, color, subtype or rarity; **Sort** by mana value, name, color, type, price
  or rarity. The choices are remembered.
- **On each card:** `−` and `+` change the number of copies, and `→ maybe` moves it to the maybeboard. Click a card
  for its full details.
- **Right-click a card** for more: move it to another board, add it to blocks, make it the commander or a partner,
  use its art as the deck's cover, or remove it.
- **Search** opens a panel that takes any Scryfall search (`t:creature o:"create a treasure"`). Drag a result onto
  the main deck or the maybeboard.
- You can also drag a card in from a Scryfall or EDHREC page open in another browser tab.
- **Tokens**, at the bottom of the tab, lists every token and emblem the commanders and main deck can make, and
  which cards make them, so you know what to bring.

Cards are checked against Scryfall when they are added, so a misspelled name is reported instead of saved.

## Blocks

![The Blocks tab with a block named Goblin makers](images/web-blocks.webp)

A block is a group of cards that serves one goal of the deck, with a one-line purpose: "Goblin makers: fill the
board so Krenko's doubling gets out of hand fast". Blocks overlap; a good card is usually in two or three. They
answer "what is this card doing here?", and the cards left **Untagged** are the first candidates to cut.

- Create a block by typing its name, then drag cards onto it. Hold Shift while dragging to move a card out of its
  old block instead of adding it to both.
- Click a card (its picture in Art, its name in Text, List and Overlap) to see its art and rules text beside the
  blocks. Click it again to close.
- **Overlap** (next to Art, Text and List) lists every card that is in two or more blocks, with its mana symbols under
  each block it is in and the blocks' names at the end of the row. The block that shares the most cards comes first.
  Click a block's name to see only that block's cards.
- **Suggest blocks with AI** asks the agent to read the deck and propose blocks. They arrive as suggestions for
  you to accept or dismiss. (Needs the API key.)
- Blocks can be published as Moxfield `#tags` (see [Publish](#publish)).

## Recommend

![The Recommend tab with scored card suggestions](images/web-recommend.webp)

Cards the deck doesn't have yet, ranked for it. For a Commander deck the candidates are the cards EDHREC lists for
its commander. Two controls add candidates and the rest filter them:

| Control | Effect |
|---|---|
| **Theme** | Adds the cards from one of the commander's EDHREC themes. |
| **Scryfall query** | Adds the cards a Scryfall search finds (up to 150) to the candidates, and gives them a small score bonus. It does **not** filter: cards that don't match the query stay in the list. |
| **Role** | Filter: only cards that do one job (ramp, draw, removal, wipe, tutor, counterspell, protection, recursion, tokens or sacrifice outlet). |
| **max $** | Filter: a price ceiling per card. |
| **new/hot** | Filter: only cards EDHREC lists as new. |
| **no lands**, **no GC** | Filter: leave out lands; leave out Game Changers. |

To see only what a query finds, use **Search** on the Cards tab instead.

Every candidate must be legal in the deck's format (the **Custom** format has no legality check). For a deck with
a commander, candidates, including the query's, are also limited to the commander's color identity. A deck in a
format without a commander (Standard, Modern, Pauper and so on) has no automatic color limit, so put one in the
query yourself, for example `id<=WU`.

Each card shows its score with the numbers behind it: synergy with this commander, the share of the commander's
decks that play it, and its price. The score is `synergy + 0.6 × inclusion`, plus small bonuses for appearing on a
theme page, being new or trending, or matching the query. A card with high synergy and low inclusion is a niche
pick specific to this commander, which is often the most interesting kind.

This ranking is built from EDHREC and Scryfall data only. It does **not** read the deck's plan, so read the card
and judge it against the plan yourself, or ask the [agent](#agent), which does read the plan.

EDHREC data is built around commanders. In a format without a commander there are no EDHREC candidates, so the
list is whatever the Scryfall query finds.

## Analyze

![The Analyze tab: summary, mana curve and roles](images/web-analyze.webp)

A health check for the deck:

- **Summary and issues:** card count against the format's size, color identity, price, the number of Game
  Changers, and anything illegal: wrong size, cards outside the commander's colors, cards not legal in the
  format, too many copies.
- **Bracket** (Commander decks): the lowest Commander bracket the list fits, by the brackets update of
  December 14, 2026, with what pushes it there. Up to 3 Game Changers and no fast mana Game Changers is
  bracket 3 (Clash); up to 6 Game Changers with at most 3 fast mana ones, any two-card combo, or more than one
  extra turn card is bracket 4 (High-Power); more than that, or mass land denial, is bracket 5 (Unlimited).
  A list with none of these shows bracket 2 (Battlecruiser); bracket 1 (Exhibition) has the same limits and is a
  matter of intent. Combos, extra turns and land denial come from Commander Spellbook. Brackets describe
  expectations, so treat the number as a starting point for the talk with your table.
- **Mana curve** and the count of each card type. Each column is split by card color; a multicolor card counts
  under each of its colors.
- **Roles:** how many lands, ramp, draw, removal and wipes the deck has against a target range, marked **low**
  when it falls short. Roles are detected from card text with simple patterns: reliable for counting, not for
  judging a card.

### Mana base

![The mana base analysis: on-curve rate per color and the hardest spells to cast](images/web-manabase.webp)

**Analyze mana** plays thousands of simulated games to see how often each spell can be cast on curve (on the turn
equal to its mana value) with this deck's lands, mana rocks and mana creatures.

- **On curve** and **Avg delay** for the whole deck and for each color, next to the number of sources and spells
  of that color. As a guide, 87% or more on curve with under 0.4 turns of delay is strong; under 80%, or over 0.6
  turns, needs work.
- **Swap one spell for a land** shows how much adding one more of each land would help.
- **Cost reductions:** cards that usually cost less than their printed mana value (Blasphemous Act, for example)
  can be given a discount or skipped, so they don't drag the numbers down.
- **Hardest to cast on curve** lists the spells the mana base struggles with most.
- **Free mulligan** switches the first free mulligan on or off.

## Combos

![The Combos tab listing combos in the deck](images/web-combos.webp)

Combo data comes from [Commander Spellbook](https://commanderspellbook.com).

- **In this deck:** complete combos, with their pieces, what they produce and step-by-step instructions under
  **How it works**. Badges mark two-card combos and ones that win the game.
- **One card away:** combos you would complete by adding a single card. Useful for finding upgrades, and for
  noticing a combo you would rather not add by accident.
- Combos that a maybeboard card would complete are listed separately.
- **Bracket estimate:** Commander Spellbook's estimate of the deck's power bracket.
- **Game mode** is for the table: tick the pieces you have in hand or in play, and the combos you can assemble
  right now rise to the top.

## Scan (under More)

Reads cards from photos. Needs the API key.

- **Add cards from photos:** lay cards out so every title is visible, take a photo or upload pictures, review what
  was read, and add it to the deck. Cards whose title was hard to read are marked **CHECK**.
- **Check physical deck:** photograph the whole deck, about 20 cards per photo. deck-helper counts what it sees
  and compares it with the list, showing which cards are missing from the photos and which are extra.

## History (under More)

A log of the deck's changes, newest first and split by day. Card changes are the heart of it: what was added,
removed or moved, on which board, when, and why. They are logged whether they came from the web app, the command
line or an agent, and agents are instructed to give a reason for each one. Renames, format and commander changes,
cover changes, block edits and mana analysis settings are logged too.

- **Card changes** (the default) shows only cards added (`+`), removed (`−`) and moved (`→`), plus imports and
  commander changes. **Everything** adds the rest.
- **Last month**, **3 months**, **6 months** or **Entire history** sets how far back the list goes. It starts at
  the last month; a button at the bottom of the list extends it when there are older changes.
- The top line counts the copies added, removed and moved in the time shown.
- Changes of the same kind made within a few minutes for the same reason are shown as one entry, so ten cards
  added in a row are one entry with ten cards, and a block edited five times is one entry marked ×5.
- Click a card that is still in the deck to see its art and text.

It is a log, not a way to undo, and it is not complete: **edits to the plan are not recorded**, so an earlier
version of the plan can't be recovered from it. Linking a deck site and **Mark as synced** are not recorded either.

The tab shows the latest 100 entries. `./dh deck history <deck> -n 500` prints more.

## Publish

Under **More**. deck-helper keeps the deck; this tab gets it onto a deck site.

1. Link the deck's Moxfield or Archidekt address (optional; a Moxfield link adds an **Open on Moxfield** button).
2. Press **Copy decklist**, open the deck on the site, and paste into **Bulk Edit** (Moxfield) or **Import**
   (Archidekt).
3. Press **Mark as synced**.

From then on **Changes since last sync** shows what you have added and cut since the site was last updated. Tick
"Include blocks as Moxfield tags" to publish each card's blocks as `#tags`.

## Playtest

![The playtester on turn 3 with lands and creatures in play](images/web-playtest.webp)

**Playtest** shuffles the deck and deals an opening hand, to see how the deck draws without an opponent. Decks in
a format with a commander start at 40 life with the commander in the command zone; other formats start at 20.

- Click a card in hand to play it, or drag it anywhere on the table. Drag along the hand to reorder it.
- Click a permanent to tap it. Right-click any card for more actions.
- Cards stay where you put them and can overlap, so an Aura or Equipment can sit on its creature.
- Click a counter or a creature's power/toughness to add one; Shift-click a counter takes one off.
  Right-click the power/toughness to type it.
- Drag a box over cards, or Shift-click them, to select several and act on them together.
- **Tokens** offers the tokens this deck's cards make.

| Key | Action | Key | Action |
|---|---|---|---|
| `N` or `Space` | Next turn | `T` | Tokens |
| `D` | Draw | `S` | Shuffle |
| `1`–`9` | Play that card from hand | `M` | Mulligan |
| `U` | Untap | `+` / `−` | Life up / down |
| `F` | Search the library | `Ctrl+C` / `Ctrl+V` | Copy and paste (token copies) |
| `G` | Graveyard | `Ctrl+A` | Select the whole table |
| `E` | Exile | `Del` | Selection to the graveyard |
| `L` | Look at the top of the library | `Z` | Undo |
| `V` | Flip the card under the pointer (`Shift+V` face down) | `R` | Restart |
| `C` | Counter on the card under the pointer (`Shift+C` removes) | `Esc` | Close |

A game is not saved: closing the playtester ends it.

## Agent

The **Agent** button opens a chat beside the deck. The agent is Claude with deck-helper's tools: it can read the
deck and its plan, look up and search cards, pull recommendations, analyze, check combos, and edit the deck. It
needs the API key ([Getting started](GETTING-STARTED.md#4-turn-on-the-ai-features-optional)).

Things to ask it:

- "What are the weakest ten cards for this plan, and what would you replace them with?"
- "I want more card draw under $5. Put suggestions on the maybeboard."
- "Does this deck have any two-card combos? I want to stay in bracket 3."
- "Suggest blocks for this deck."

How it behaves:

- It puts suggestions on the **maybeboard** unless you ask it to change the main deck.
- The cards it adds, removes or moves are recorded in **History** with its reason. If it rewrites the plan, the
  old text is not kept (see [History](#history-under-more)).
- Its tool calls are shown in the chat, so you can see what it looked up.
- The menu at the top picks the model for your next message: Haiku 5.5 (fastest, cheapest), Sonnet 5.5 (the
  default) or Opus 5.5 (strongest reasoning).
- A chat is not saved. It lasts until you close the panel, reload the page or open another deck.
