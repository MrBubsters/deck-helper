# Local development

How to get deck-helper running from a fresh clone, and how the pieces fit together while you work on it.

## Prerequisites

| Tool | Version | Used for |
|---|---|---|
| Python | 3.10+ (3.12 tested) | core library, CLI, MCP server, web API |
| Node.js + npm | Node 20+ (24 tested) | building the web UI |
| git | any recent | |

On Debian/Ubuntu, `python3 -m venv` needs the `python3-venv` package (`sudo apt install python3-venv`).

The core library (`deckhelper/` minus `web/` and `mcp_server.py`) uses only the Python standard library.
The MCP server, web API and in-app agent need the optional extras installed below.

## 1. Clone and install

```bash
git clone git@github.com:MrBubsters/deck-helper.git   # or https://github.com/MrBubsters/deck-helper.git
cd deck-helper

# Python: virtualenv + editable install with all extras (mcp, fastapi, uvicorn, anthropic)
python3 -m venv .venv
.venv/bin/pip install -e ".[mcp,web]"

# Web UI
cd web && npm install && cd ..
```

An editable install (`-e`) means Python changes take effect on the next run without reinstalling.
It also puts three commands in `.venv/bin/`: `dh`, `dh-mcp`, `dh-web`. (`./dh` in the repo root runs the
CLI with your system Python and needs no install.)

## 2. Configure (optional)

```bash
mkdir -p ~/.config/deck-helper
cp .env.example ~/.config/deck-helper/.env    # or ./.env in the repo root; both are read
```

| Variable | Needed for | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | in-app agent | Without it the agent panel shows setup instructions; everything else works. |
| `DECKHELPER_MODEL`, `DECKHELPER_EFFORT` | agent defaults | Default `claude-sonnet-5-5` / `medium`; the panel can switch per message. |
| `DECKHELPER_DECKS_DIR`, `DECKHELPER_CACHE_DIR` | moving data | Defaults: `~/.local/share/deck-helper/decks`, `~/.cache/deck-helper`. |
| `MOXFIELD_USER_AGENT` | Moxfield read API | Only with a User-Agent approved by Moxfield support. Never spoof a browser UA. |

`./dh paths` prints where decks, cache and config resolve to.

**Never commit `.env`.** It is git-ignored; keep it that way.

## 3. Run it

Two processes in development, so both Python and the UI hot-reload:

```bash
# terminal 1: API on :8787, restarts on Python changes
.venv/bin/dh-web --no-browser --reload

# terminal 2: UI on :5173 with hot reload; /api is proxied to :8787
cd web && npm run dev
```

Open http://localhost:5173.

For a production-style single process, build the UI into the Python package and let `dh-web` serve it:

```bash
cd web && npm run build && cd ..     # writes deckhelper/web/static/ (git-ignored)
.venv/bin/dh-web                      # http://127.0.0.1:8787, opens a browser
```

API docs (OpenAPI/Swagger) are at http://127.0.0.1:8787/api/docs.

### MCP server

```bash
.venv/bin/dh-mcp                      # stdio, for Claude Desktop / Claude Code
.venv/bin/dh-mcp --http --port 8765   # streamable HTTP
claude mcp add deck-helper -- "$PWD/.venv/bin/dh-mcp"
```

### Working on a throwaway deck store

Point the app at a scratch directory so experiments don't touch your real decks:

```bash
mkdir -p .devdata/decks          # git-ignored
DECKHELPER_DECKS_DIR=$PWD/.devdata/decks .venv/bin/dh-web --no-browser --reload
```

## 4. Tests and checks

```bash
.venv/bin/python -m unittest discover tests   # all tests, offline (network and Claude API are stubbed)
python3 -m unittest discover tests            # stdlib-only run; agent tests skip without the extras
cd web && npm run build                       # TypeScript type-check + production build
```

Run all three before pushing.

## TypeScript port (in progress)

The backend is being ported to TypeScript in stages (see `docs/ROADMAP.md`). Until it reaches parity, the
Python package is what `dh`, `dh-mcp` and `dh-web` run. The TypeScript code lives in an npm workspace:

```bash
npm install                         # repo root: installs the workspace (TypeScript + Node types only)
npm test                            # runs packages/*/test with node --test (no build step)
npm run typecheck
```

The TypeScript web app (`apps/web`: React UI + Hono API + in-app agent) and MCP server (`packages/mcp`) are
complete and can already replace the Python ones:

```bash
npm install && npm run build        # repo root: install the workspace, build the UI into apps/web/dist
npm run web                         # dh-web on http://127.0.0.1:8787 (add -- --host 0.0.0.0 for your phone)
npm run dev:server -w @deck-helper/web   # API with auto-restart on :8787   } UI development:
npm run dev                              # Vite on :5173 (proxies /api)    } two terminals
```

MCP server:

```bash
node packages/mcp/src/main.ts                      # stdio
node packages/mcp/src/main.ts --http --port 8765   # streamable HTTP at /mcp
claude mcp add deck-helper -- node "$PWD/packages/mcp/src/main.ts"
```

`packages/core` has no runtime dependencies: Node >= 22.18 runs the `.ts` files directly, `node:sqlite`
backs the HTTP cache, and `node --test` runs the tests. It reads and writes the same deck JSON as the
Python version (byte-identical; see `packages/core/test/fixtures`), so both can share a deck folder.

## How the code fits together

```
deckhelper/service.py      every operation, as plain functions returning dicts  <- add features here first
  ├─ cli.py                `dh`      (JSON output for agents, see CLAUDE.md)
  ├─ mcp_server.py         `dh-mcp`  (MCP tools; also the tool registry the in-app agent uses)
  └─ web/app.py            `dh-web`  (FastAPI JSON API + serves the built UI)
       └─ web/agent.py     in-app agent: Claude tool loop over the MCP tools, streamed to the browser (SSE)
web/src/                   React + TypeScript UI (Vite)
```

Data sources: `scryfall.py` (cards, images, prices), `edhrec.py` (synergy, themes), `archidekt.py`
(read-only import), `moxfield.py` (text publish plan). HTTP goes through `http.py` (per-host rate limits,
thread-safe SQLite cache). Decks are JSON files written by `deck.py` (atomic saves; `schema` field).

Adding a feature usually means: a function in `service.py` -> an MCP tool in `mcp_server.py` (the in-app
agent gets it automatically) -> a route in `web/app.py` -> UI in `web/src/` -> a test in `tests/`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `dh-web` says "UI not built" | `cd web && npm run build`, or use `npm run dev` on :5173. |
| Agent panel: "isn't configured" | Set `ANTHROPIC_API_KEY`, restart `dh-web`. |
| Card data looks stale | `./dh cache clear` |
| Moxfield returns 403 | Expected without an approved User-Agent: use text export/import (see README). |
| `ModuleNotFoundError: mcp` / `fastapi` | You're on system Python; use `.venv/bin/...` or reinstall with `.[mcp,web]`. |
