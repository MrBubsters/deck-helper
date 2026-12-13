# Local development

How to get deck-helper running from a fresh clone, and how the pieces fit together while you work on it.

## Prerequisites

| Tool | Version | Used for |
|---|---|---|
| Node.js + npm | Node 22.18+ (24 tested) | everything: runs TypeScript directly (type stripping), `node:sqlite`, `node --test` |
| git | any recent | |

There is no build step for the backend: Node runs the `.ts` files as-is. Only the web UI is bundled (Vite).

## 1. Clone and install

```bash
git clone git@github.com:MrBubsters/deck-helper.git   # or https://github.com/MrBubsters/deck-helper.git
cd deck-helper
npm install          # one install for the whole workspace
npm run build        # builds the web UI into apps/web/dist
```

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
| `DECKHELPER_DATABASE_URL` | shared deck database | `postgres://...`: decks and covers live in PostgreSQL instead of the decks dir. See [DATABASE.md](DATABASE.md). Tests blank it, so they never touch a real database. |
| `MOXFIELD_USER_AGENT` | Moxfield read API | Only with a User-Agent approved by Moxfield support. Never spoof a browser UA. |

`./dh paths` prints where decks, cache and config resolve to. **Never commit `.env`** (it is git-ignored).

## 3. Run it

```bash
npm run web                               # http://127.0.0.1:8787 (serves the built UI + API)
npm run web -- --host 0.0.0.0 --no-auth   # reachable from your phone on the same network (no login: trusted LAN only)
                                          # by IP address; for a name like mypc.local add --allowed-host mypc.local
                                          # (other host names get a 421: that stops DNS-rebinding attacks)
```

Without `--no-auth`, `dh-web` refuses any host but loopback unless accounts are configured
(`DECKHELPER_AUTH_SECRET`, `DECKHELPER_DATABASE_URL` and friends, see `npm run web -- --help`). To put it on the
internet, follow [DEPLOYMENT.md](DEPLOYMENT.md).

To try accounts locally without sending email, print the codes in the server log instead. Use a throwaway
PostgreSQL, never the shared one (accounts made there would lock the CLI out until it sets `DECKHELPER_OWNER`):

```bash
docker run -d --name dh-test-db -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17
export DECKHELPER_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres \
  DECKHELPER_AUTH_SECRET=$(openssl rand -base64 32) DECKHELPER_PUBLIC_URL=http://127.0.0.1:8787 DECKHELPER_MAIL=console
node apps/web/server/main.ts users add you@example.com --admin
node apps/web/server/main.ts import-decks ~/.local/share/deck-helper/decks --owner you@example.com   # optional
npm run web     # log in at http://127.0.0.1:8787; the code appears in this terminal
```

UI development, two terminals, both hot-reloading:

```bash
npm run dev:server -w @deck-helper/web    # API on :8787, restarts on server/core changes
npm run dev                               # Vite on :5173, proxies /api to :8787
```

MCP server:

```bash
npm run mcp                                           # stdio
node packages/mcp/src/main.ts --http --port 8765      # streamable HTTP at /mcp
claude mcp add deck-helper -- node "$PWD/packages/mcp/src/main.ts"
```

CLI: `./dh --help` (the shim works from any directory; `npm link -w @deck-helper/cli` puts `dh` on your PATH).

### Working on a throwaway deck store

Point the app at a scratch directory so experiments don't touch your real decks:

```bash
mkdir -p .devdata/decks          # git-ignored
DECKHELPER_DECKS_DIR=$PWD/.devdata/decks npm run web -- --no-browser
```

If your `.env` sets `DECKHELPER_DATABASE_URL`, also pass `DECKHELPER_DATABASE_URL=` (empty) to use the scratch
directory: otherwise the app keeps using the shared database. The Postgres store's tests run against PGlite (an
in-process Postgres), so `npm test` needs no database server.

## 4. Tests and checks

```bash
npm test             # every package, offline (HTTP and the Claude API are faked)
npm run typecheck    # strict TypeScript, all packages
npm run build        # UI bundle
```

Run all three before pushing. Tests use `node --test`; a single package: `npm test -w @deck-helper/core`.

GitHub Actions runs the same three on every pull request and on `main`, with Node 22 and 24
(`.github/workflows/checks.yml`).

## How the code fits together

```
packages/core/src/          @deck-helper/core: no runtime dependencies
  scryfall, edhrec, spellbook, archidekt, moxfield   data clients (http.ts: rate limits + SQLite cache)
  deck.ts                   deck files (JSON), text import/export, blocks, history, diff
  analysis.ts, recommend.ts roles/curve/issues; candidate pool + scoring
  service.ts                every operation as a plain async function   <- add features here first
  tools.ts, schema.ts       the tool registry: each agent tool defined once (JSON Schema + handler)
packages/cli/               dh        (JSON output for agents, see CLAUDE.md)
packages/mcp/               dh-mcp    (publishes core's tools over MCP)
apps/web/
  src/                      React UI (types come from core, type-only)
  server/app.ts             dh-web    (Hono JSON API + the built UI)
  server/agent.ts           in-app agent: Claude tool loop over core's tools, SSE to the browser
```

Adding a feature usually means: a function in `service.ts` → a tool in `tools.ts` (the MCP server **and** the
in-app agent get it automatically) → a route in `apps/web/server/app.ts` → UI in `apps/web/src/` → a CLI command
if agents need it → tests next to each.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `dh-web` says "UI not built" | `npm run build`, or use `npm run dev` on :5173. |
| Agent panel: "isn't configured" | Set `ANTHROPIC_API_KEY`, restart `dh-web`. |
| Card data looks stale | `./dh cache` (clears the HTTP cache) |
| Moxfield returns 403 | Expected without an approved User-Agent: use text export/import (see README). |
| `ERR_MODULE_NOT_FOUND` when starting `dev:server` | Run `npm install` from the repository root to install workspace dependencies, then retry. |
| `SyntaxError` / "Unknown file extension .ts" | Node is too old; deck-helper needs Node 22.18+. |
