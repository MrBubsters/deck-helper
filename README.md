# deck-helper

Commander deckbuilding with card data from Scryfall, synergy data from EDHREC and combos from Commander
Spellbook. Three ways in, one engine:

- **`dh`**: the command line an agent drives (JSON out). `CLAUDE.md` is its operating manual.
- **`dh-mcp`**: an MCP server, so Claude Desktop, Claude Code or any MCP client can build and edit decks.
- **`dh-web`**: a local web app with card art for editing decks by hand, plus an in-app agent and a solo playtester (shuffle up, mulligan, goldfish a few turns).

Decks are stored locally with full history and the reason for every change. Moxfield and Archidekt are import
sources and publish targets, not the database: no deck host has a supported write API (see `docs/ROADMAP.md`).

## Install

Needs Node.js 22.18 or newer (24 recommended). TypeScript runs directly; there is no build step except for the UI.

```bash
git clone git@github.com:MrBubsters/deck-helper.git && cd deck-helper
npm install
npm run build          # builds the web UI into apps/web/dist (only needed for `npm run web`)
```

## Run

The web app is one process: `dh-web` (`apps/web/server/main.ts`) is a Hono server that serves the JSON API
under `/api` **and** the built UI from `apps/web/dist`. There is no separate backend to start.

```bash
npm run web                               # API + built UI on http://127.0.0.1:8787 (needs `npm run build` first)
npm run web -- --no-browser --port 9000   # options: --host, --port, --no-browser (all: npm run web -- --help)
```

To host it on a server you and invited friends can reach from anywhere, each with their own decks and an emailed
login code, see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

### Development (hot reload): two terminals

```bash
npm run dev:server   # terminal 1: backend API on :8787, restarts on server/ or packages/core changes
npm run dev          # terminal 2: Vite UI on http://localhost:5173, proxies /api to :8787
```

Open **:5173** while developing. You don't need `npm run build` for this. To keep test edits away from your real
decks, start the backend with `DECKHELPER_DECKS_DIR=$PWD/.devdata/decks npm run dev:server`.
Optional config (API key for the in-app agent, data paths) goes in `.env`; see `.env.example`.

## Use

```bash
./dh deck import-url https://archidekt.com/decks/123456/my-deck
./dh recommend --deck my-deck --role draw --no-lands --brief
./dh deck analyze my-deck
./dh deck combos my-deck --brief
```

Moxfield: export the deck as text (Export → copy), then `./dh deck import - --name "Deck" --moxfield-id <url>` with
the text on stdin, or use **Paste list** in the web app. To publish, copy the decklist from the Publish tab
(or `./dh mox push <deck> --text-only`) into Moxfield's Bulk Edit.

### MCP server

```bash
claude mcp add deck-helper -- node /path/to/deck-helper/packages/mcp/src/main.ts
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "deck-helper": { "command": "node", "args": ["/path/to/deck-helper/packages/mcp/src/main.ts"] } } }
```

`--http --port 8765` serves streamable HTTP at `/mcp` instead of stdio.

### Where your data lives

Decks: `~/.local/share/deck-helper/decks`, cache: `~/.cache/deck-helper`, config: `~/.config/deck-helper`
(XDG variables respected). Override with `DECKHELPER_DECKS_DIR` / `DECKHELPER_CACHE_DIR`; `./dh paths` prints them.
To share decks between several sites (e.g. prod and dev), keep them in PostgreSQL instead: set
`DECKHELPER_DATABASE_URL` and run `./dh store migrate` once. See [docs/DATABASE.md](docs/DATABASE.md).
The same database can hold invite-only accounts for a hosted site ([docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)); then
the CLI and MCP server also need `DECKHELPER_OWNER=<your account's email>`.
`.env` is read from the repo root and from `~/.config/deck-helper/.env`.

### In-app agent

The web app's **Agent** panel uses the same tools as the MCP server. It defaults to Claude Sonnet 5.5; the panel
can switch to Haiku 5.5 (cheapest) or Opus 5.5 (strongest) per message (`DECKHELPER_MODEL` / `DECKHELPER_EFFORT`
change the defaults). It needs `ANTHROPIC_API_KEY` in `~/.config/deck-helper/.env` (or the environment); restart
`dh-web` after setting it. Every edit the agent makes is logged in the deck's history with its reason.

### Development

Full setup guide: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

```bash
npm test             # all packages, offline
npm run typecheck
```

Layout: `packages/core` (data clients, deck store, operations, the shared tool registry) with three thin front
ends: `packages/cli` (`dh`), `packages/mcp` (`dh-mcp`), `apps/web` (UI + `dh-web`). Agent skills are in
`.claude/skills/`.
