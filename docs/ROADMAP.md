# deck-helper: from personal tool to shippable product

Research and decisions from 2026-11-07; status and next steps brought up to date on 2026-12-12.

## Where decks live: research findings

The question was whether to keep Moxfield as the deck's home, switch hosts, or own the deck ourselves.
Checked on 2026-11-07 from this machine with an honest User-Agent:

| Host | Read API | Write API | Finding |
|---|---|---|---|
| Moxfield | no | no | `api2.moxfield.com` answers 403 from Cloudflare. Support will whitelist a User-Agent on request, but [moxfield-public #143](https://github.com/moxfield/moxfield-public/issues/143) (open since Nov 2025, confirmed again Aug 2026) shows a whitelisted UA still cannot obtain an auth token, so writes are impossible even with approval. Moxfield's own feature list says it imports from Archidekt and TappedOut URLs and from pasted text. |
| Archidekt | yes, informal | no | `GET https://archidekt.com/api/decks/<id>/` returns the full deck JSON (verified). Staff say on [their forum](https://archidekt.com/forum/thread/40353/1) that reading is "open and public", undocumented, unsupported, and may be locked down if load becomes a problem; they ask for a link back. The 2018 ToS still says personal non-commercial use and no automated queries, so written permission is needed before a distributed product relies on it. |
| Deckstats | no | no | Cloudflare challenge; no API docs found. |
| TappedOut, Aetherhub, MTGGoldfish | no | no | Nothing usable. |
| ManaBox (500K+ users) | no | no | Imports Moxfield/Archidekt/Scryfall URLs and plain text; exports text. |
| Scryfall | yes | n/a | Card data only. Images are hotlinkable from `cards.scryfall.io`. |

Every tool in the ecosystem accepts the plain `1 Card Name (SET) 123` text format.

**Decision:** deck-helper is the source of truth. Hosts are import sources and publish targets.
Do not build sync on reverse-engineered write endpoints: they break and may violate terms.

## Architecture

```
packages/core/       @deck-helper/core, no runtime dependencies
  scryfall/edhrec/spellbook/archidekt/moxfield   data clients (rate-limited, SQLite-cached)
  deck.ts            the Deck model: text import/export, blocks, history, diff
  store.ts           the deck store: files, or PostgreSQL through packages/store-postgres
  analysis.ts, manabase.ts, recommend.ts
  service.ts         THE API SURFACE: plain async functions returning JSON-able data
  tools.ts           the agent tool registry (one definition per tool)
packages/store-postgres/   the PostgreSQL deck store
packages/cli/        dh       -> service
packages/mcp/        dh-mcp   -> tools (MCP SDK)
apps/web/            React UI + Hono server (dh-web) -> service; in-app agent -> tools (Claude SDK)
.claude/skills/      agent workflows (build-deck, find-cards, sync-moxfield)
```

Three front ends, one service layer, one tool registry. An agent working through MCP, the in-app agent and a person
in the web app edit the same deck files, and every change carries a reason into the deck's history.

## Status

Done (0.2.0):
- Service layer; MCP server (26 tools + `deck://` resource) tested over stdio with a real client
- Web app: deck list, art/list views grouped by type, +/- quantities, autocomplete add, maybeboard
  promotion, commander banner, notes/plan editing, analysis (curve by color, color distribution, roles vs. targets, issues, price),
  EDHREC recommendations with score explanations and one-click add, history, publish (copy text, diff
  since last sync, mark synced, link hosts), new/import dialog (new, Archidekt URL, pasted text)
- Archidekt URL import (also `dh deck import-url`)
- Card images in every Scryfall summary (`images.small/normal/art_crop/back`)
- Packaging (superseded by the TypeScript port below)

Done (0.2.1):
- Per-user data directories (XDG) with env overrides, `dh paths`, deck JSON `schema` field
- In-app agent panel: Claude tool loop over the MCP tool registry (one definition, two front ends), SSE streaming,
  server-side sessions, tool calls shown inline, deck refreshes when the agent edits it

Done (0.3.0, as of 2026-12-12):
- The TypeScript port (below)
- Deck formats beyond Commander (Standard, Pauper, Modern, Brawl and others; `dh deck formats`)
- Blocks, cover art, the Combos tab (Commander Spellbook), the tokens list and the mana base simulation
- Web editor: grouping and sorting, art/text/list views, a right-click card menu, drag and drop between boards,
  from the Scryfall search panel and from Scryfall or EDHREC pages
- Reading cards from photos, and a solo playtester
- The PostgreSQL deck store ([DATABASE.md](DATABASE.md)) and invite-only accounts
  ([design/multi-user.md](design/multi-user.md))
- 38 agent tools in the shared registry

## TypeScript port

Decided 2026-11-08: move the backend to TypeScript (one language with the UI, shared API types, easier
packaging; official MCP and Claude SDKs exist for TS). Done in five stacked PRs (#2-#6); Python removed in the last:

1. Workspace + `packages/core` data clients and deck store (Scryfall, EDHREC, Spellbook, Archidekt,
   Moxfield text plan, deck JSON byte-compatible with Python), tests ported
2. Analysis, recommendations, service operations, and tool definitions shared by MCP and the agent
3. `packages/mcp` (MCP server on the shared tools)
4. Web server (Hono) + in-app agent, UI switched over with shared API types
5. CLI, docs and skills updated; Python removed

## Next steps, in order

1. **Permissions and risk.** Email Archidekt (read API in a distributed tool, attribution) and EDHREC
   (`json.edhrec.com` is their site's internal data, not a public API). Add a fallback ranking that uses
   only Scryfall `edhrec_rank` + role heuristics so recommendations still work if EDHREC closes the door.
   Confirm Commander Spellbook's expectations for the combo API (`backend.commanderspellbook.com`, open and
   keyless; we cache for a day and credit them in the UI) before a public release.
2. **Web editor polish.** Keyboard shortcuts; set/printing picker (Scryfall
   `/cards/search?q=!"name"&unique=prints`); bulk paste into an existing deck; undo via history; light theme.
   (Dragging between boards and group-by are done.)
3. **Agent polish.** Persist chat sessions to disk; approval gate for mainboard edits (ask before cutting);
   show the agent's proposed swaps as cards; let the agent see the current tab/selection.
4. **Moxfield bridge.** Browser extension that reads the open Moxfield deck page in the user's own session
   and sends it to the local app, and pastes the publish text into Bulk Edit. No server-side Moxfield calls.
5. **Tests and CI.** Record Scryfall/EDHREC/Archidekt fixtures for offline tests of recommend/analyze;
   GitHub Actions for `npm test`, `npm run typecheck` and `npm run build`.
6. **Hosted.** Accounts and a database for decks (same JSON shape) are built. Not built: sharing decks between
   users, public deck URLs, and EDHREC/Scryfall caches shared server-side.

## Running it

```bash
npm install && npm run build      # workspace + web UI
npm run web                        # http://127.0.0.1:8787
npm run mcp                        # stdio MCP server for Claude Desktop / Claude Code
./dh --help                        # CLI
```

Next packaging step: publish `@deck-helper/*` to npm. Node does not strip types inside `node_modules`, so published
packages need a small build (tsc with `rewriteRelativeImportExtensions` + `.d.ts`), which also lets the UI drop the
Node types it currently uses to follow core's types.
