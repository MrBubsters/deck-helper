# deck-helper

**deck-helper is a deckbuilding workbench for Magic: The Gathering that runs on your own computer.** It is built
for Commander and also handles 60-card formats such as Standard, Pauper and Modern.

You edit decks in a web app with full card art. Behind it, one engine pulls card data from Scryfall, "what people
actually play" from EDHREC and combos from Commander Spellbook, so it can recommend cards, check your mana, find the
combos you didn't know you had, and let you goldfish a few turns. The same engine is open to AI agents (Claude
Desktop, Claude Code or the built-in agent panel), which can build and tune decks for you and record the reason for
each card they add or cut.

Your decks stay on your machine as plain files, each with a history of its card changes. Moxfield and Archidekt
are places you import from and publish to; they are not where the deck lives.

![The Cards tab of a Krenko deck: the deck list on the left, the commander, plan and card art grid on the right](docs/images/web-cards.webp)

## What you can do with it

- **Edit decks by hand** with card art, text or list views; group and sort cards; drag cards in from a Scryfall
  search; keep a maybeboard and a sideboard; see the tokens to bring.
- **Get recommendations** for a deck, ranked by EDHREC synergy and popularity. Widen the candidates with one of the
  commander's themes or a Scryfall query, and filter them by role (ramp, draw, removal, ...) or price.
- **Analyze a deck**: mana curve, role counts against targets, legality and size problems, price, and a simulated
  mana base that shows how often each spell is castable on curve.
- **See your combos**: the ones already in the deck and the ones a single card away, with a power-bracket estimate
  (data from Commander Spellbook).
- **Organize by purpose** with *blocks*: overlapping groups of cards that each serve one goal ("Goblin makers",
  "Sacrifice payoffs"), like Moxfield tags.
- **Playtest solo**: shuffle up, mulligan and play out turns on a virtual table.
- **Work with an AI agent** that reads the deck's plan, looks up real card text and proposes or applies changes.
  It is optional and needs your own Anthropic API key.
- **Import and publish**: bring a deck in from an Archidekt link, a pasted list or (with the API key) photos of the
  physical cards; copy it back out as text for Moxfield, Archidekt or any other deck site.

| | |
|---|---|
| ![Combos tab listing the deck's combos with the cards involved](docs/images/web-combos.webp) **Combos** in the deck and one card away | ![Analyze tab with the mana curve and role counts](docs/images/web-analyze.webp) **Analysis**: curve, roles, issues, price |
| ![Blocks tab showing a block of goblin token makers](docs/images/web-blocks.webp) **Blocks**: cards grouped by what they are for | ![Playtester with lands and creatures on the table and a hand of cards](docs/images/web-playtest.webp) **Playtester**: goldfish a few turns |

There is a tour of every screen in [docs/WEB-APP.md](docs/WEB-APP.md).

## How it fits together

```mermaid
flowchart LR
  subgraph ways["Three ways in"]
    web["Web app (dh-web)<br/>card art editor, playtester, agent panel"]
    mcp["MCP server (dh-mcp)<br/>for Claude Desktop and Claude Code"]
    cli["Command line (dh)<br/>JSON output for agents and scripts"]
  end
  core["One engine<br/>recommendations, analysis, combos, deck edits"]
  subgraph sources["Card data, fetched and cached"]
    scryfall["Scryfall<br/>card text, prices, legality, art"]
    edhrec["EDHREC<br/>synergy, popularity, themes"]
    spellbook["Commander Spellbook<br/>combos, bracket estimate"]
  end
  decks[("Your decks<br/>files on your computer")]
  web --> core
  mcp --> core
  cli --> core
  core --> scryfall
  core --> edhrec
  core --> spellbook
  core <--> decks
```

All three front ends call the same code and edit the same decks, so a change made by an agent shows up in the web
app, and the other way round.

## Quick start

You need [Node.js](https://nodejs.org) 22.18 or newer, git and an internet connection (card data is fetched from
Scryfall, EDHREC and Commander Spellbook as you go, then cached). The repository is private: you also need a
GitHub account that has been given access, with an SSH key added to it. Without an SSH key, clone with
`gh repo clone MrBubsters/deck-helper` instead (see
[Getting started](docs/GETTING-STARTED.md#1-install)).

```bash
git clone git@github.com:MrBubsters/deck-helper.git
cd deck-helper
npm install        # downloads the dependencies
npm run build      # builds the web interface (a few seconds)
npm run web        # starts the app and opens http://127.0.0.1:8787 in your browser
```

Press **New / Import** to create your first deck or bring one in. Stop the app with `Ctrl+C`; start it again with
`npm run web`. Nothing else needs to be installed or configured: the agent, the MCP server and the database are
all optional.

The step-by-step version, with settings, the AI features, updating, backups and troubleshooting, is in
[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md).

## Choose your setup

| You want to | Do this |
|---|---|
| Use it yourself on one computer | The quick start above, or [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md) for the details. The app answers only on that computer. |
| Use it from your phone, tablet or other computers at home | Run it on one always-on machine and open it from the rest of your home network: [docs/HOME-SERVER.md](docs/HOME-SERVER.md). |
| Edit the same decks from several of your own installs | Keep the decks in a PostgreSQL database instead of files: [docs/DATABASE.md](docs/DATABASE.md). |

## Using it with Claude

**In the web app.** The **Agent** button opens a chat next to your deck. Put an Anthropic API key in `.env`
(see [Getting started](docs/GETTING-STARTED.md#4-turn-on-the-ai-features-optional)) and restart the app. It uses
Claude Sonnet 5.5 by default; you can switch to Haiku 5.5 (cheapest) or Opus 5.5 (strongest) for each message. The
same key lets the app read cards from photos.

**From Claude Code or Claude Desktop.** The MCP server gives Claude the same deck tools, with no API key needed on
deck-helper's side:

```bash
claude mcp add deck-helper -- node "$PWD/packages/mcp/src/main.ts"    # run inside the deck-helper folder
```

For Claude Desktop, add this to `claude_desktop_config.json` with the real path to your copy:

```json
{
  "mcpServers": {
    "deck-helper": { "command": "node", "args": ["/path/to/deck-helper/packages/mcp/src/main.ts"] }
  }
}
```

**From the command line.** `./dh` prints JSON for agents and scripts, or readable lines with `--brief`:

```bash
./dh deck import-url https://archidekt.com/decks/123456/my-deck
./dh recommend --deck my-deck --role draw --no-lands --brief
./dh deck analyze my-deck
./dh deck combos my-deck --brief
./dh --help                      # every command; ./dh deck --help for a group
```

When you open this folder in Claude Code, [CLAUDE.md](CLAUDE.md) teaches it how to drive `dh`, and three skills
are available: `/build-deck`, `/find-cards` and `/sync-moxfield`.

## Moxfield and Archidekt

No deck site offers a supported way for other programs to write to it, so deck-helper keeps the deck and treats
the sites as import sources and publish targets:

- **Import from Archidekt:** paste the deck's link into **New / Import → Import URL**.
- **Import from Moxfield or anywhere else:** export the deck as text there and paste it into
  **New / Import → Paste list**.
- **Publish:** on the deck's **Publish** tab (under **More**), copy the decklist and paste it into Moxfield's
  **Bulk Edit** or Archidekt's **Import**. The tab shows what changed since you last published.

## Where your data lives

| What | Where (under your home folder) |
|---|---|
| Decks, one JSON file each, plus uploaded cover images (unless you chose the [database](docs/DATABASE.md)) | `~/.local/share/deck-helper/decks` |
| Cached card data (safe to delete) | `~/.cache/deck-helper` |
| Your settings file | `~/.config/deck-helper/.env`, or `.env` in the deck-helper folder |

`./dh paths` prints the folders in use. To back up your decks, run `./dh store export <folder>`, or copy the decks
folder if you have not moved your decks into a database (see
[backing up](docs/GETTING-STARTED.md#backing-up-and-moving-your-decks)). Settings, and how to move these folders,
are covered in [Getting started](docs/GETTING-STARTED.md#3-settings-optional).

## Documentation

| Guide | For |
|---|---|
| [Getting started](docs/GETTING-STARTED.md) | Installing and running on one computer, settings, AI features, updating, backups, troubleshooting |
| [Home server](docs/HOME-SERVER.md) | Running it on one machine for every device on your home network |
| [Web app tour](docs/WEB-APP.md) | What each screen and tab does, and the playtester's keys |
| [Shared database](docs/DATABASE.md) | Keeping decks in PostgreSQL so several installs share them |
| [Development](docs/DEVELOPMENT.md) | Working on deck-helper's code: layout, tests, checks |
| [Contributing](CONTRIBUTING.md) | Rules for branches, commits and pull requests |
| [CLAUDE.md](CLAUDE.md) | The operating manual for an agent driving the `dh` command line |
| [Roadmap](docs/ROADMAP.md) | Why decks live here rather than on a deck site, and what is planned |

## Credits

Card data, prices and images come from [Scryfall](https://scryfall.com). Synergy and popularity data come from
[EDHREC](https://edhrec.com). Combos and bracket estimates come from
[Commander Spellbook](https://commanderspellbook.com). deck-helper caches what it fetches and identifies itself
honestly to each service.

deck-helper is an unofficial fan project. It is not affiliated with or endorsed by Wizards of the Coast, Scryfall,
EDHREC, Commander Spellbook, Moxfield or Archidekt. Magic: The Gathering, its card names, text and art are
property of Wizards of the Coast.
