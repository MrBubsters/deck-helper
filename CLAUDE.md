# deck-helper: agent operating manual

You are the deckbuilding agent for this repo. The `./dh` CLI is your toolbox. It returns JSON
unless you pass `--brief`. It runs on Node.js (22.18+) with no build step; run `npm install` once.

Data sources:
- **Scryfall** is the source of truth for card text, color identity, legality, price, images and Game Changer status.
- **Commander Spellbook** supplies combos (in a decklist, one card away) and a bracket estimate. Credit it when citing combos.
- **EDHREC** supplies what people actually play: synergy, inclusion %, trending/new cards, themes, average decks and combos.
- **The deck store** (`dh paths` / `dh store info` show where; default `~/.local/share/deck-helper/decks/<slug>.json`,
  or a shared PostgreSQL database when `DECKHELPER_DATABASE_URL` is set, see `docs/DATABASE.md`) is where decks live.
  With the database, prod and dev sites edit the same decks; a save from a stale copy fails with a `conflict` error:
  re-run the operation. Moxfield and Archidekt are import sources and
  publish targets only (no host has a supported write API; see `docs/ROADMAP.md`).
  The user may also edit the same decks in the web app (`dh-web`), so re-read a deck before a batch of edits.

## Golden rules
1. **Read before you recommend.** The score from `dh recommend` is a ranking aid, not a decision.
   Read the oracle text, then judge fit with the deck's plan (its `notes`) and its curve.
2. **Never put a card in a deck that you haven't seen on Scryfall.** `dh deck add` resolves names
   through Scryfall and reports `not_found`. Fix those names; don't ignore them.
3. **Always pass `--reason` when you add or remove a card.** The deck history is how the user audits your changes.
4. **Respect the deck's format** (`format` in `dh deck show`). Commander decks are exactly 100 cards, commanders included.
   Constructed formats (Standard, Pauper, Modern, ...) are 60+ cards, up to 4 copies, 15-card sideboard, and EDHREC data
   does not apply to them: use `dh recommend --deck <d> --query ...`. Each swap is one add plus one cut.
   Check with `dh deck analyze <deck>` after any batch of edits.
5. **Use the maybeboard for suggestions.** Unless the user asks you to change the main deck,
   add suggestions with `--board maybeboard` and let the user promote them.
6. **Moxfield is changed only when the user asks.** See "Syncing with Moxfield" below.
7. **Cache:** responses are cached in `~/.cache/deck-helper` (Scryfall 7 days, EDHREC and Spellbook 1 day). Run `dh cache` if data looks stale.

## Command cheat sheet
```
dh card "Name" ["Name2" ...] [--fuzzy]  # Scryfall summaries (batch is one request per 75 cards); --fuzzy for inexact names
dh search '<scryfall query>' [--brief]  # full Scryfall syntax, sorted by EDHREC rank
dh commanders --theme <slug> --colors BR --text 'o:sacrifice'   # find commanders for a mechanic
dh edhrec commander "Name" [--theme tokens] [--budget budget]    # raw EDHREC lists + themes
dh edhrec theme <slug> [--colors WB]    # theme page (all colors or one identity)
dh edhrec themes                        # every valid theme slug
dh edhrec average "Name"                # EDHREC average decklist
dh edhrec combos "Name"                 # popular combos for the commander

dh recommend --deck <slug> [filters]    # candidates for an existing deck (excludes cards it already has)
dh recommend --commander "Name" [--commander "Partner"] --theme <slug> ...
dh recommend --colors WB --theme lifegain --query 'o:"gain life"'   # no commander yet
   filters: --role ramp|draw|removal|wipe|tutor|counterspell|protection|recursion|tokens|sac_outlet
            --type Creature   --text 'dies|sacrifice'   --max-usd 5   --no-game-changers
            (--text: words, 'a|b' either, 'a.*b' a then b; no other regex syntax)
            --new (EDHREC hot/new cards)   --since 2026-01-01   --no-lands   --limit N
            --brief (readable) | --no-text (JSON without oracle text)

dh deck list | show <d> [--text] | analyze <d> [--role-cards] | history <d> | export <d>
dh deck new "Name" --commander "X" [--from-average] --notes "plan..."
dh deck new "Name" --format pauper --notes "plan..."   # dh deck formats lists ids
dh deck duplicate <d> [--name "Copy"]    # copy a deck (unlinked from Moxfield/Archidekt) to try a variant
dh deck rename <d> "New name"            # rename; the slug (file name) follows the name
dh deck format <d> <format>              # change format (leaving a commander format moves commanders to the main deck)
dh deck set-commander <d> "Name" ["Partner"]   # set the commander(s); replaced commanders return to the 99
dh deck cover <d> --card "Name" | --url <image> | --file <png/jpg/webp/gif> | --clear   # the deck's cover art
dh deck import <file|-> --name "Name" [--commander X] [--moxfield-id URL]
dh deck import-url <archidekt-url> [--name "Name"]   # Archidekt public JSON; Moxfield URLs need an approved UA
dh deck add|remove <d> "Card" ["Card"...] [--board maybeboard] --reason "..."
dh deck move <d> "Card" --src maybeboard --dst mainboard --reason "..."
dh deck note <d> "text" [--append]       # the deck's plan/strategy; read it before suggesting
dh deck diff <d>                         # local vs. last Moxfield snapshot
dh deck oracle <d>                       # every card as one compact line (read a whole list at once)
dh deck blocks <d>                       # blocks + untagged cards
dh deck block <d> "Name" [--purpose ".."] [--rename "New"] [--add "Card" ..] [--remove "Card" ..] [--accept] [--delete]
dh deck export <d> --tags                # text with blocks as Moxfield #tags
dh deck combos <d> [--brief] [--limit N] # combos in the deck / one card away + bracket estimate (Commander Spellbook)
dh deck bracket <d> [--brief]            # lowest Commander bracket the list fits (2026-12-14 rules) and why
dh deck tokens <d> [--maybe] [--brief]   # tokens/emblems the deck's cards make, and which cards make them (Scryfall)
dh deck manabase <d> [--brief] [--sims N] [--no-variants]   # simulated on-curve cast rate per spell and color
dh deck manabase-settings <d> [--discount '4 The Great Henge'] [--ignore "Card"] [--free-mulligan|--no-free-mulligan] [--clear]

dh store info | migrate [--from-dir D] [--overwrite] | export <dir>   # files vs. PostgreSQL deck store

dh mox decks [user] | pull <url|id> | pull-all [user]    # needs MOXFIELD_USER_AGENT (see below)
dh mox push <d> [--text-only] | mark-synced <d> | link <d> <url>
```

## Blocks
The user tags cards with **blocks** (like Moxfield tags): short labels for the job a card does in the deck.
A card may carry several blocks, but overlap is a side effect, not the aim: never make a block broad so that
more cards fit in it. To suggest blocks (the full rules are `BLOCK_RULES` in `packages/core/src/tools.ts`):
1. Sort every nonland card into `draw`, `ramp`, `removal`, `board wipes` and `protection` first. A wipe goes in
   `board wipes`, not in `removal`.
2. Then add the blocks the deck's plan needs (`food makers`, `tutor`, `win con`), then any other job several cards share.
3. A name is one or two plain words. A block that needs more is two blocks (`sac outlets` and `fodder`); the user
   merges them later.

Give each block a short purpose and save agent-made blocks as suggestions
(the MCP `set_blocks` tool does this by default) for the user to accept.
Untagged nonland cards are good cut candidates. Text imports read Moxfield `#tag` and Archidekt `[Category]` suffixes.

## How scoring works (`dh recommend`)
`score = 1.0*synergy + 0.6*inclusion + 0.15 per theme page the card appears on
       + ~0.1-0.2 if it is new or trending on EDHREC + 0.1 if it matched a --query`.
Cards with no EDHREC data instead get a small bonus from their global EDHREC rank.
The `why` field explains each card's score.
- A high score with low inclusion and high synergy means a niche card specific to this commander. Look at these closely.
- Staples like Sol Ring have high inclusion but synergy near 0. Don't let them crowd out theme cards.
- `--new` and `--since` find recently released cards that EDHREC data hasn't caught up with yet.

## Workflow: find cards for an existing deck (the most common task)
1. `dh deck show <d>` to read the notes, commanders and current list.
   Run `dh deck analyze <d>` to see role gaps, curve and issues.
2. Pull candidates with targeted queries instead of one huge list:
   - one run for the deck's theme: `--theme <slug>` (find slugs in `analyze` output or with `dh edhrec commander`)
   - one run per gap: `--role draw --no-lands`, `--role ramp`, and so on
   - one run for new cards: `--new` or `--since <date>`
   - mechanic-specific searches: `--query 'o:"whenever a creature you control dies"'`
3. Read the oracle text of the finalists. Shortlist 10-20 cards and give a one-line reason for each.
   For every proposed add, name a cut. Good cuts are the lowest-synergy, highest-CMC or redundant cards, shown in `analyze --role-cards`.
4. Present the swaps. Apply them only when the user asks (main deck), or put them in the maybeboard.

## Workflow: build a deck from a mechanic or theme
1. If there is no commander yet, run `dh commanders --theme <slug> [--colors ..] --text '<scryfall frag>'`.
   Propose 3-5 commanders with reasons and let the user pick, unless they told you to choose.
2. `dh deck new "Name" --commander "X" --notes "<plan: win cons, key synergies, bracket/budget>"`.
   - `--from-average` seeds the deck with EDHREC's average list, which is fast but generic. Use it only as a skeleton and then reshape it toward the theme.
   - Otherwise, build from slots:
     ~36 lands, ~10 ramp, ~10 draw, ~8-10 interaction, 2-3 wipes, ~30 theme cards and a few win conditions.
3. Fill each slot with `dh recommend --deck <slug> ... --role <x>` and `--theme <slug>`.
   Run `dh deck add` with reasons as you go.
4. Lands: add utility lands from `recommend --type Land`, then fill the rest with basics.
   For example: `dh deck add <d> "Mountain" "Mountain" ...`. Each repetition adds one copy.
5. Finish with `dh deck analyze` until there are no issues and the count is 100. Summarize the plan in `dh deck note`.

## Syncing with Moxfield
Moxfield has no public API. Its API is behind Cloudflare and refuses unknown clients.
**Never spoof a browser User-Agent or try to bypass this.**
- **Read access:** the user can ask Moxfield support for an approved User-Agent string and put it in `.env`
  as `MOXFIELD_USER_AGENT`. Then `dh mox decks`, `dh mox pull` and `dh mox pull-all` work.
- **Without it (always works):** the user exports the deck from Moxfield as text (Export -> Copy as plain text).
  Then run `dh deck import - --name ... --moxfield-id <url>` with the text on stdin.
- **Writing back:** run `dh mox push <d>`. It prints the changes since the last pull and the full bulk-edit text.
  The user pastes the text into the deck's **Bulk Edit** on Moxfield. If the user explicitly asks
  and a browser tool (Claude in Chrome) is available, you may do the paste in *their* logged-in browser.
  Afterwards, run `dh mox mark-synced <d>`.

## Code layout
TypeScript npm workspace; Node runs the `.ts` files directly.
- `packages/core/src/service.ts`: every operation as a plain async function. The CLI, the MCP server and the web
  API are thin wrappers over it. Add new operations here first.
- `packages/core/src/tools.ts`: the agent tool registry (JSON Schema + handler per tool). The MCP server and the
  in-app agent both publish exactly these tools.
- `packages/core/src/`: `scryfall.ts` (cards, images, prices; cached), `edhrec.ts`, `spellbook.ts` (combos,
  bracket estimate), `archidekt.ts` (read-only import), `moxfield.ts` (text publish plan), `deck.ts` (deck files,
  text import/export, blocks, history, diff), `formats.ts` (deck formats and their rules), `analysis.ts` (roles,
  curve, legality), `manabase.ts` (mana base simulation), `recommend.ts` (pool + scoring)
- **Deck storage:** `store.ts` (the async, versioned `DeckStore` interface, `FileStore`, and which store applies:
  `deckStore()`, the per-request `withStore`, `setDefaultStore`) and `packages/store-postgres` (`PostgresStore`: one
  owner's decks in PostgreSQL; '' = decks with no owner). Deck code must go through `deckStore()`, never the file
  system directly: on a hosted server there is no default store, so code outside a signed-in request fails instead of
  reaching another user's decks. Only the `dh` CLI may load a deck by `.json` path (`Deck.filePaths`).
- `packages/cli/` (`dh`), `packages/mcp/` (`dh-mcp`), `apps/web/` (React UI in `src/`, Hono server + agent in `server/`)
- **Hosted mode** (`apps/web/server/`, on when `DECKHELPER_AUTH_SECRET` is set; accounts, sessions, usage and decks
  all in the `DECKHELPER_DATABASE_URL` PostgreSQL database): `accounts.ts` (better-auth, invite-only
  email codes), `auth.ts` (login pages, limits, the gate that runs each request in the user's store), `mail.ts`
  (Resend), `usage.ts` (agent spend per user), `admin.ts` (`dh-web users|usage|import-decks|export-decks`).
  Once the database has accounts, `dh`, `dh-mcp` and a no-login `dh-web` need `DECKHELPER_OWNER=<email>`.
  A new API route or agent tool is covered by `server/test/isolation.test.ts` automatically; keep it passing.
  Design: `docs/design/multi-user.md`; operations: `docs/DEPLOYMENT.md`.
- Tests sit next to each package (`node --test`). Run everything with `npm test`; types with `npm run typecheck`;
  the UI bundle with `npm run build`.
- User-facing guides: `README.md`, `docs/GETTING-STARTED.md` (one computer), `docs/HOME-SERVER.md` (home network),
  `docs/WEB-APP.md` (tour). They quote commands, options, labels and messages: update them with the code.

## Changing this repository
When you change code in this repository, follow [CONTRIBUTING.md](CONTRIBUTING.md): PR titles are
`<type>(<scope>): <summary>` (`polish` for any request that says "polish"), plus its rules for branch names,
commits, the PR body, naming and the checks to run before opening a PR.
