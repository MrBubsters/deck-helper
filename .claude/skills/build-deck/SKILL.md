---
name: build-deck
description: Build a complete 100-card Commander deck around a mechanic, theme or commander. Uses EDHREC data and Scryfall card data, or produces a large ranked card pool for the user to choose from. Use when the user asks to build, brew or generate a deck, or asks for a card pool for a theme.
---

# Build a deck

Inputs to pin down (ask only if missing and not inferable): the mechanic/theme, colors or commander, budget, and bracket/power level.
Also ask whether the user wants a **finished deck** or a **card pool** to pick from.

1. **Commander.** If none is given: `./dh commanders --theme <edhrec-slug> [--colors XY] --text '<scryfall fragment>'`.
   Find valid theme slugs with `./dh edhrec themes`. Propose 3-5 commanders with reasons.
2. **Create the deck:** `./dh deck new "<Name>" --commander "<X>" --notes "<plan>"`.
   The notes should state the win conditions, key synergies, budget and bracket. Every later decision is checked against them.
3. **Card pool** (for "give me a list", stop after this step and present it):
   `./dh recommend --deck <d> --theme <slug> [--theme <slug2>] --query '<mechanic search>' --limit 150 --no-text`.
   Group the results by role and type, and call out the high-synergy niche picks and new or hot cards.
4. **Fill slots.** For each slot, run `./dh recommend --deck <d> --role <r>` (plus `--theme` where it helps). Read the oracle text before adding.
   Targets: ~36 lands, 10 ramp, 10 draw, 8-10 interaction, 2-3 wipes, ~30 theme or engine cards, and 2-4 win conditions.
   Add each card with `./dh deck add <d> "Card" --reason "<slot>: <why>"`.
5. **Lands:** add utility and fixing lands with `./dh recommend --deck <d> --type Land`, then add basics to reach 100.
6. **Check** with `./dh deck analyze <d>`. Fix every item under `issues` and reach exactly 100 cards. Re-check `role_gaps`.
7. **Present** the deck: the plan, key cards by role, the curve, the estimated price and the top 10 maybeboard alternates.
   Offer to push it to Moxfield with `./dh mox push <d>`.
