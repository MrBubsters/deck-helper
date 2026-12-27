# deck-helper

A deckbuilding workbench for Magic: The Gathering that you run yourself. It is built for Commander and also handles
60-card formats such as Standard, Pauper and Modern.

You edit decks in a web app with full card art. Card data comes from Scryfall, "what people actually play" from
EDHREC and combos from Commander Spellbook. AI agents (the built-in panel, Claude Code or Claude Desktop) can use
the same tools to build and tune your decks.

![The Cards tab of a Krenko deck: the deck list on the left, the commander, plan and card art grid on the right](docs/images/web-cards.webp)

## Features

- **Deck editor:** art, text and list views, Scryfall search with drag and drop, a maybeboard and sideboard, and
  the tokens to bring.
- **Recommendations** ranked by EDHREC synergy and popularity. Add candidates with a theme or a Scryfall query, and
  filter by role or price.
- **Analysis:** mana curve, role counts, legality, price, the Commander bracket the list fits and why, and a
  simulated mana base that shows how often each spell is castable on curve.
- **Combos** already in the deck and one card away.
- **Blocks:** short labels for the job each card does ("ramp", "sac outlets"), like Moxfield tags.
- **Playtester:** goldfish a few turns on a virtual table.
- **History** of the cards added, cut and moved, with the reasons given.
- **AI agent** (optional) that reads the deck's plan and real card text, then suggests or makes changes.
- **Photo scanning** (optional): read cards from photos, or check a physical deck against its list.

| | |
|---|---|
| ![Combos tab listing the deck's combos with the cards involved](docs/images/web-combos.webp) **Combos** | ![Analyze tab with the mana curve and role counts](docs/images/web-analyze.webp) **Analysis** |
| ![Blocks tab showing a block of goblin token makers](docs/images/web-blocks.webp) **Blocks** | ![Playtester with lands and creatures on the table and a hand of cards](docs/images/web-playtest.webp) **Playtester** |

The [web app tour](docs/WEB-APP.md) covers every screen.

## Quick start

You need [Node.js](https://nodejs.org) 22.18 or newer, git and an internet connection.

```bash
git clone https://github.com/MrBubsters/deck-helper.git
cd deck-helper
npm install
npm run build      # builds the web interface
npm run web        # opens http://127.0.0.1:8787
```

Press **New / Import** to create a deck or bring one in. Everything else is optional; settings, updating, backups
and troubleshooting are in [Getting started](docs/GETTING-STARTED.md).

## Other setups

| You want to | Guide |
|---|---|
| Use it from every device on your home network | [Home server](docs/HOME-SERVER.md) |
| Put it on the internet, with logins for the people you invite | [Deployment](docs/DEPLOYMENT.md) |
| Run it in a Docker container on your server | [Docker](docs/DOCKER.md) |
| Share the same decks between several installs | [Shared database](docs/DATABASE.md) |

## Using it with Claude

- **In the web app:** put an Anthropic API key in `.env` and restart to turn on the **Agent** panel and photo
  scanning ([setup](docs/GETTING-STARTED.md#4-turn-on-the-ai-features-optional)).
- **In Claude Code or Claude Desktop:** connect the MCP server; deck-helper needs no API key for this. For Claude
  Code, run this inside the `deck-helper` folder
  ([Claude Desktop setup](docs/GETTING-STARTED.md#5-connect-claude-code-or-claude-desktop-optional)):

  ```bash
  claude mcp add deck-helper -- node "$PWD/packages/mcp/src/main.ts"
  ```

- **In this folder with Claude Code:** [CLAUDE.md](CLAUDE.md) teaches it the `dh` command line, and the skills
  `/build-deck`, `/find-cards` and `/sync-moxfield` cover the common jobs.

## Command line

`./dh` prints JSON for agents and scripts; many commands take `--brief` for readable output.

```bash
./dh recommend --deck my-deck --role draw --no-lands --brief
./dh deck analyze my-deck
./dh --help                      # every command group; ./dh deck --help for one group
```

## Your decks

Decks are JSON files in `~/.local/share/deck-helper/decks`, unless you use a [database](docs/DATABASE.md).
`./dh paths` shows the folders in use, and `./dh store export <folder>` makes a backup.

Moxfield and Archidekt have no supported way for other programs to write to them, so you import from them and
publish back by pasting text:

- **Import** with **New / Import**: an Archidekt link under **Import URL**, or a text export from any site under
  **Paste list**.
- **Publish** from **More → Publish**: copy the decklist and paste it into Moxfield's **Bulk Edit** or Archidekt's
  **Import**.

## Contributing

[Development](docs/DEVELOPMENT.md) covers the code layout and tests, [Contributing](CONTRIBUTING.md) the rules for
branches and pull requests, and the [Roadmap](docs/ROADMAP.md) what is planned.

## Credits

Card data, prices and images come from [Scryfall](https://scryfall.com), synergy and popularity data from
[EDHREC](https://edhrec.com), and combos from [Commander Spellbook](https://commanderspellbook.com), whose data
also feeds the bracket analysis.

deck-helper is an unofficial fan project. It is not affiliated with or endorsed by Wizards of the Coast, Scryfall,
EDHREC, Commander Spellbook, Moxfield or Archidekt. Magic: The Gathering, its card names, text and art are
property of Wizards of the Coast.
