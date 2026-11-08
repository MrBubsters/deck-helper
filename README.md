# deck-helper

Commander deckbuilding with card data from Scryfall and synergy data from EDHREC. Three ways in, one engine:

- **`dh`**: the CLI an agent drives (JSON out). `CLAUDE.md` is its operating manual.
- **`dh-mcp`**: an MCP server so Claude Desktop, Claude Code or any MCP client can build and edit decks.
- **`dh-web`**: a local web app with card art for editing decks by hand.

Decks are stored locally (`decks/<slug>.json`) with full history and the reason for every change. Moxfield and
Archidekt are import sources and publish targets, not the database: no deck host has a supported write API
(see `docs/ROADMAP.md` for the research).

## Install

```bash
python3 -m venv .venv && .venv/bin/pip install -e ".[mcp,web]"   # core is stdlib-only; extras add mcp + fastapi
cd web && npm install && npm run build && cd ..                  # builds the UI into deckhelper/web/static
```

## Use

```bash
.venv/bin/dh-web                     # opens http://127.0.0.1:8787
.venv/bin/dh deck import-url https://archidekt.com/decks/123456/my-deck
./dh recommend --deck my-deck --role draw --no-lands --brief
./dh deck analyze my-deck
```

Moxfield: export the deck as text (Export → copy), then `./dh deck import - --name "Deck" --moxfield-id <url>`
with the text on stdin, or use **Paste list** in the web app. To publish, copy the decklist from the Publish tab
(or `./dh mox push <deck>`) into Moxfield's Bulk Edit.

### MCP server

Claude Desktop (`claude_desktop_config.json`) or Claude Code (`claude mcp add`):

```json
{ "mcpServers": { "deck-helper": { "command": "/path/to/deck-helper/.venv/bin/dh-mcp" } } }
```

```bash
claude mcp add deck-helper -- /path/to/deck-helper/.venv/bin/dh-mcp
```

### Where your data lives

Decks: `~/.local/share/deck-helper/decks`, cache: `~/.cache/deck-helper`, config: `~/.config/deck-helper`
(XDG variables respected). Override with `DECKHELPER_DECKS_DIR` / `DECKHELPER_CACHE_DIR`. `dh paths` prints them.
`.env` is read from the repo root and from `~/.config/deck-helper/.env`.

### In-app agent

The web app has an **Agent** panel that drives the same tools as the MCP server. It defaults to Claude Sonnet 5.5;
a picker in the panel switches to Haiku 5.5 (cheapest) or Opus 5.5 (strongest) per message
(`DECKHELPER_MODEL` / `DECKHELPER_EFFORT` change the defaults). It needs Claude API credentials: put `ANTHROPIC_API_KEY=...`
in `~/.config/deck-helper/.env` (or export it), then restart `dh-web`. Every edit the agent makes is logged in the
deck's history with its reason. Server-side refusal fallbacks are enabled by default.

### Development

Full setup guide: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).


```bash
.venv/bin/dh-web --no-browser --reload      # API on :8787
cd web && npm run dev                        # UI on :5173, proxies /api to :8787
python3 -m unittest discover tests           # offline tests
```

Layout: `deckhelper/service.py` is the shared operation layer; `cli.py`, `mcp_server.py` and `web/app.py` are thin
wrappers over it. Agent skills are in `.claude/skills/`.
