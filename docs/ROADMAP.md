# deck-helper: from personal tool to shippable product

Last updated 2026-11-07.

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
deckhelper/            core library, stdlib only
  scryfall.py          card data, images, search (cached, rate-limited)
  edhrec.py            synergy / inclusion / themes / average decks / combos
  archidekt.py         read-only import adapter
  moxfield.py          text-based publish plan (+ optional approved-UA read)
  deck.py              local deck model, text import/export, history, diff
  analysis.py          roles, curve, legality
  recommend.py         candidate pool + scoring
  service.py           THE API SURFACE: plain functions returning dicts
  cli.py               `dh`      -> service
  mcp_server.py        `dh-mcp`  -> service   (extra: mcp)
  web/app.py           `dh-web`  -> service   (extra: web; serves the built UI)
web/                   React + TypeScript (Vite) card-art deck editor -> builds into deckhelper/web/static
.claude/skills/        agent workflows (build-deck, find-cards, sync-moxfield)
```

Three front ends, one service layer. An agent working through MCP and a human working in the web app
edit the same deck files, and every change carries a reason into the deck's history.

## Status

Done (0.2.0):
- Service layer; MCP server (26 tools + `deck://` resource) tested over stdio with a real client
- Web app: deck list, art/list views grouped by type, +/- quantities, autocomplete add, maybeboard
  promotion, commander banner, notes/plan editing, analysis (curve, roles vs. targets, issues, price),
  EDHREC recommendations with score explanations and one-click add, history, publish (copy text, diff
  since last sync, mark synced, link hosts), new/import dialog (new, Archidekt URL, pasted text)
- Archidekt URL import (also `dh deck import-url`)
- Card images in every Scryfall summary (`images.small/normal/art_crop/back`)
- Packaging: `pyproject.toml` with `dh`, `dh-mcp`, `dh-web` entry points and `[mcp]`, `[web]` extras

Done (0.2.1):
- Per-user data directories (XDG) with env overrides, `dh paths`, deck JSON `schema` field
- In-app agent panel: Claude tool loop over the MCP tool registry (one definition, two front ends), SSE streaming,
  server-side sessions, tool calls shown inline, deck refreshes when the agent edits it

## TypeScript port

Decided 2026-11-08: move the backend to TypeScript (one language with the UI, shared API types, easier
packaging; official MCP and Claude SDKs exist for TS). Staged PRs, Python stays the runtime until parity:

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
2. **Web editor polish.** Drag cards between boards; keyboard shortcuts; set/printing picker (Scryfall
   `/cards/search?q=!"name"&unique=prints`); group-by (type/cmc/color/role); bulk paste into an existing deck;
   undo via history; light theme.
3. **Agent polish.** Persist chat sessions to disk; approval gate for mainboard edits (ask before cutting);
   show the agent's proposed swaps as cards; let the agent see the current tab/selection.
4. **Moxfield bridge.** Browser extension that reads the open Moxfield deck page in the user's own session
   and sends it to the local app, and pastes the publish text into Bulk Edit. No server-side Moxfield calls.
5. **Tests and CI.** Record Scryfall/EDHREC/Archidekt fixtures for offline tests of recommend/analyze;
   GitHub Actions for `unittest` + `npm run build`; publish to PyPI with the built UI included.
6. **Hosted later.** The web API is already a clean boundary. Multi-user means accounts, a database for
   decks (same JSON shape), public deck URLs, and the EDHREC/Scryfall caches shared server-side.

## Running it

```bash
python3 -m venv .venv && .venv/bin/pip install -e ".[mcp,web]"
(cd web && npm install && npm run build)     # builds the UI into deckhelper/web/static
.venv/bin/dh-web                              # http://127.0.0.1:8787
.venv/bin/dh-mcp                              # stdio MCP server for Claude Desktop / Claude Code
```
