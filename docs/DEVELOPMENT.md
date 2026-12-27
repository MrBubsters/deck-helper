# Development

How to work on deck-helper's code: running it with hot reload, the checks to run, and how the pieces fit together.
To install and use deck-helper, read [GETTING-STARTED.md](GETTING-STARTED.md) instead. The rules for branches,
commits and pull requests are in [CONTRIBUTING.md](../CONTRIBUTING.md).

## Prerequisites

| Tool | Version | Used for |
|---|---|---|
| Node.js + npm | Node 22.18+ (24 tested) | Everything: Node runs the TypeScript directly (type stripping), and provides `node:sqlite` and `node --test` |
| git | any recent | |

There is no build step for the backend: Node runs the `.ts` files as they are. Only the web UI is bundled (Vite).

## 1. Clone and install

```bash
git clone git@github.com:MrBubsters/deck-helper.git
cd deck-helper
npm install          # one install for the whole workspace
npm run build        # builds the web UI into apps/web/dist
```

## 2. Settings

Settings are described in [GETTING-STARTED.md](GETTING-STARTED.md#3-settings-optional). The ones that matter
while developing:

| Variable | Notes |
|---|---|
| `ANTHROPIC_API_KEY` | The in-app agent and photo reading. Without it the agent panel shows setup instructions; everything else works. |
| `DECKHELPER_DECKS_DIR` | Point it at a scratch folder so experiments don't touch your real decks (see below). |
| `DECKHELPER_DATABASE_URL` | Decks in PostgreSQL instead of files ([DATABASE.md](DATABASE.md)). Tests blank it, so they never touch a real database. |
| `DECKHELPER_OWNER` | Whose decks to use, once that database has accounts. |
| `DECKHELPER_CONFIG_DIR` | Where the second `.env` is read from (default `~/.config/deck-helper`). |
| `DECKHELPER_TTL_SCRYFALL`, `_EDHREC`, `_SPELLBOOK`, `_ARCHIDEKT`, `_MOXFIELD` | Cache lifetimes in seconds (defaults: 7 days, 1 day, 1 day, 0, 0). |
| `MOXFIELD_USER_AGENT` | Only a User-Agent approved by Moxfield support. Never spoof a browser's. |

`.env` is read from the repository root and from the config folder; `./dh paths` prints what is in use.
**Never commit `.env`** (git ignores it).

## 3. Run it

```bash
npm run web                               # http://127.0.0.1:8787: the built UI and the API in one process
npm run web -- --help                     # every option
```

`dh-web` (`apps/web/server/main.ts`) is one Hono server that serves the JSON API under `/api` and the built UI
from `apps/web/dist`. There is no separate backend to start.

For UI work, run two terminals, both hot-reloading, and open **http://localhost:5173**:

```bash
npm run dev:server   # terminal 1: the API on :8787, restarts when server/ or packages/ code changes
npm run dev          # terminal 2: Vite on :5173, proxies /api to :8787
```

`npm run build` isn't needed for this.

MCP server:

```bash
npm run mcp                                           # stdio
node packages/mcp/src/main.ts --http --port 8765      # streamable HTTP at http://127.0.0.1:8765/mcp
claude mcp add deck-helper -- node "$PWD/packages/mcp/src/main.ts"
```

CLI: `./dh --help`. The `dh` shim works from any directory; `npm link -w @deck-helper/cli` puts `dh` on your PATH.

### A throwaway deck store

Point the app at a scratch folder so experiments don't touch your real decks:

```bash
mkdir -p .devdata/decks          # git-ignored
DECKHELPER_DECKS_DIR=$PWD/.devdata/decks npm run dev:server
```

If your `.env` sets `DECKHELPER_DATABASE_URL`, also pass `DECKHELPER_DATABASE_URL=` (empty): otherwise the app
keeps using the shared database. The PostgreSQL store's tests run against PGlite (an in-process Postgres), so
`npm test` needs no database server.

### Listening beyond this computer

`dh-web` refuses any `--host` but loopback unless accounts are configured or you pass `--no-auth`. It also answers
only to loopback names, IP addresses and names given with `--allowed-host`; any other `Host` header gets a 421,
which stops DNS-rebinding attacks. The supported no-login setup for a trusted home network is described in
[HOME-SERVER.md](HOME-SERVER.md).

### Hosted mode (accounts)

Setting `DECKHELPER_AUTH_SECRET` turns on invite-only accounts with emailed login codes, kept with each user's
decks in the PostgreSQL database. This is how the maintainer's own server runs; its runbook is
[DEPLOYMENT.md](DEPLOYMENT.md) and its design is [design/multi-user.md](design/multi-user.md).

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

## 4. Tests and checks

```bash
npm test             # every package, offline (HTTP and the Claude API are faked)
npm run typecheck    # strict TypeScript, all packages
npm run build        # the UI bundle
```

Run all three before pushing. Tests use `node --test` and sit next to each package; for a single package:
`npm test -w @deck-helper/core`.

GitHub Actions runs the same three on every pull request and on `main`, with Node 22 and 24
(`.github/workflows/checks.yml`). It also builds and smoke-tests the Docker image, and publishes it from `main` and
`v*` tags: [DOCKER.md](DOCKER.md).

## How the code fits together

```mermaid
flowchart TD
  cli["packages/cli<br/>dh"] --> service
  mcp["packages/mcp<br/>dh-mcp"] --> tools
  ui["apps/web/src<br/>React UI"] --> api["apps/web/server/app.ts<br/>dh-web JSON API"]
  api --> service
  agent["apps/web/server/agent.ts<br/>in-app agent"] --> tools
  tools["core/tools.ts<br/>tool registry"] --> service["core/service.ts<br/>every operation"]
  service --> clients["scryfall, edhrec, spellbook,<br/>archidekt, moxfield"]
  service --> store["core/store.ts<br/>deck store"]
  store --> files[("deck files")]
  store --> pg[("PostgreSQL<br/>packages/store-postgres")]
```

```
packages/core/src/          @deck-helper/core: no runtime dependencies
  scryfall, edhrec, spellbook, archidekt, moxfield   data clients (http.ts: rate limits + SQLite cache)
  config.ts                 paths and settings (.env loading)
  deck.ts                   the Deck model: text import/export, blocks, history, diff
  store.ts                  the deck store interface, the file store, and which store applies
  formats.ts                deck formats and their rules
  analysis.ts, manabase.ts  roles, curve and issues; the mana base simulation
  recommend.ts              candidate pool + scoring
  service.ts                every operation as a plain async function   <- add features here first
  tools.ts, schema.ts       the tool registry: each agent tool defined once (JSON Schema + handler)
packages/store-postgres/    the PostgreSQL deck store (used when DECKHELPER_DATABASE_URL is set)
packages/cli/               dh        (JSON output for agents, see CLAUDE.md)
packages/mcp/               dh-mcp    (publishes core's tools over MCP)
apps/web/
  src/                      React UI (types come from core, type-only)
  server/main.ts            dh-web    (options, startup checks, admin commands)
  server/app.ts             the Hono JSON API + the built UI
  server/agent.ts           in-app agent: Claude tool loop over core's tools, SSE to the browser
  server/auth.ts, accounts.ts, limits.ts, mail.ts, usage.ts, admin.ts   hosted mode (accounts)
deploy/                     service and proxy files for the maintainer's server
deploy/docker/              compose files and the image's smoke test (see DOCKER.md; the Dockerfile is at the root)
.claude/skills/             agent workflows: build-deck, find-cards, sync-moxfield
```

Adding a feature usually means: a function in `service.ts` → a tool in `tools.ts` (the MCP server **and** the
in-app agent get it automatically) → a route in `apps/web/server/app.ts` → UI in `apps/web/src/` → a CLI command
if agents need it → tests next to each.

Deck code must go through `deckStore()` and never touch the file system directly, so that it works with either
store and, on a server with accounts, stays inside the signed-in user's decks.

In the UI, a card that can be clicked to show its art and rules text uses `useCardPane(deck)`
(`apps/web/src/components/cardPane.tsx`): spread `cardPane.opens(name)` onto any element, put `cardPane.hostClass`
on the tab's wrapper and render `cardPane.pane` as its second child. The Blocks and Analyze tabs do this.

## Keeping the docs true

The user-facing guides ([README](../README.md), [GETTING-STARTED.md](GETTING-STARTED.md),
[HOME-SERVER.md](HOME-SERVER.md), [WEB-APP.md](WEB-APP.md)) quote commands, options, labels and messages from the
app. When you change one of those, update the guide in the same pull request. The screenshots in `docs/images/`
are 1440×900 captures of a deck made with
`./dh deck new "Krenko Goblins" --commander "Krenko, Mob Boss" --from-average`, saved as WebP.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `dh-web` says "UI not built" | `npm run build`, or use `npm run dev` on :5173. |
| Agent panel: "isn't configured" | Set `ANTHROPIC_API_KEY`, restart `dh-web`. |
| Every edit in the Vite dev UI gets a 403 "Cross-site request refused" | The `/api` proxy must keep the browser's `Host` header (`changeOrigin: false` in `apps/web/vite.config.ts`). |
| Card data looks stale | `./dh cache` clears the HTTP cache. |
| Moxfield commands say they need an approved User-Agent | Expected without one: use text export/import (see [GETTING-STARTED.md](GETTING-STARTED.md#bringing-decks-in-and-publishing-them)). |
| `ERR_MODULE_NOT_FOUND` when starting `dev:server` | Run `npm install` from the repository root to install workspace dependencies, then retry. |
| `SyntaxError` / "Unknown file extension .ts" | Node is too old; deck-helper needs Node 22.18+. |
