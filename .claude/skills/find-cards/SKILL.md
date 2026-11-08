---
name: find-cards
description: Suggest new cards for one of the user's existing Commander decks. Uses EDHREC synergy and hot/new cards plus Scryfall data, and pairs each add with a cut. Use when the user asks for upgrades, new cards, replacements or "what should I add" for a deck.
---

# Find cards for a deck

Arguments: a deck (slug or name), plus optional focus: a role, a theme, budget, "new cards", or bracket.

1. Load the deck: `./dh deck show <deck>` (read `notes` = the plan) and `./dh deck analyze <deck> --role-cards`.
   If the deck isn't local, ask the user for its Moxfield link or exported text. Then run
   `./dh mox pull <url>`, or `./dh deck import - --name ... --moxfield-id <url>` if pull is unavailable.
2. Gather candidates with several narrow calls (use `--no-text` and then `./dh card` for the finalists, or `--brief` to skim):
   - theme: `./dh recommend --deck <d> --theme <slug> --limit 40`
   - each gap from `role_gaps`: `./dh recommend --deck <d> --role <role> --no-lands --limit 20`
   - new and trending: `./dh recommend --deck <d> --new` and `./dh recommend --deck <d> --since <~6 months ago>`
   - mechanic text the deck cares about: `--query 'o:"..."'`
   - respect any limits the user gave: `--max-usd`, `--no-game-changers`
3. Read the oracle text of every finalist. Drop cards that don't fit the plan, even if they score high.
4. Reply with a table: **Add | Cut | Why**. Group it as: theme upgrades, fixes for gaps, and new or hot cards.
   Each cut must come from the deck's current list and have a reason (low synergy, off-plan, redundant or expensive CMC).
5. Change the deck only if the user asks. Default to the maybeboard:
   `./dh deck add <d> "Card" --board maybeboard --reason "..."`.
   If the user wants the changes on Moxfield, run `./dh mox push <d>` and follow its instructions.
