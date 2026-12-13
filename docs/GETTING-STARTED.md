# Getting started: deck-helper on one computer

This guide takes you from nothing to a running deck-helper that you use yourself, on the computer it is installed
on. It takes about five minutes. Everything past step 2 is optional.

In this setup the app answers only on the computer it runs on (`127.0.0.1`), so nobody else on your network can
open it. To use it from your phone or other computers at home, finish this guide first and then follow
[HOME-SERVER.md](HOME-SERVER.md).

```mermaid
flowchart LR
  browser["Your browser<br/>http://127.0.0.1:8787"] --> app["deck-helper web app<br/>(npm run web)"]
  app --> files[("Deck files<br/>~/.local/share/deck-helper/decks")]
  app --> net["Scryfall, EDHREC,<br/>Commander Spellbook"]
```

## What you need

| | |
|---|---|
| **Node.js 22.18 or newer** (24 is what it is developed on) | Check with `node -v`. Install it from [nodejs.org](https://nodejs.org) or with a version manager such as [nvm](https://github.com/nvm-sh/nvm) (`nvm install 24`). npm comes with it. |
| **git** | To download the code and to update it later. |
| **An internet connection** | Card data is fetched from Scryfall, EDHREC and Commander Spellbook when it is first needed, then cached. Card images load in your browser straight from Scryfall. |
| **A current browser** | Any recent Chrome, Firefox, Safari or Edge. |

deck-helper is developed on Linux, and these instructions apply to macOS as well. On Windows, the simplest route is
[WSL](https://learn.microsoft.com/windows/wsl/install) (Windows Subsystem for Linux): install it, then follow this
guide inside the WSL terminal.

There is nothing to compile and no database to set up. Node runs the TypeScript code directly; only the web
interface is built, once, in step 1.

## 1. Install

```bash
git clone git@github.com:MrBubsters/deck-helper.git
cd deck-helper
npm install        # downloads the dependencies into this folder
npm run build      # builds the web interface into apps/web/dist
```

The repository is private, so the clone needs a GitHub account that has been given access, and git has to be
able to sign in as that account. The command above uses SSH, which needs
[an SSH key added to your GitHub account](https://docs.github.com/authentication/connecting-to-github-with-ssh);
without one it fails with `Permission denied (publickey)`. On a new computer or a fresh WSL install, the quicker
route is the [GitHub CLI](https://cli.github.com), which signs in through your browser:

```bash
gh auth login                               # once; choose GitHub.com and HTTPS
gh repo clone MrBubsters/deck-helper        # instead of the git clone line above
```

Every command in this guide is run from inside the `deck-helper` folder.

## 2. Run it

```bash
npm run web
```

The terminal prints the address and your browser opens it:

```
deck-helper web: http://127.0.0.1:8787/
  accounts: off (local mode, decks in files)
```

If no browser window appears (usual under WSL, or on a computer without a desktop), open the printed address
yourself. Leave the terminal open while you use the app. Stop it with `Ctrl+C` and start it again the same way;
your decks are saved as you go.

Options go after a `--`:

```bash
npm run web -- --no-browser      # don't open a browser window
npm run web -- --port 9000       # use another port (http://127.0.0.1:9000)
npm run web -- --help            # every option
```

### Your first deck

Press **New / Import** at the top of the sidebar. It offers four ways to start:

| Tab | What it does |
|---|---|
| **New deck** | Name it, choose a format and a commander, and write down the plan. For Commander you can tick "Seed with EDHREC's average deck" to start from a typical 100-card list for that commander and reshape it. |
| **Import URL** | Paste an Archidekt deck link. |
| **Paste list** | Paste a decklist as text, as exported by Moxfield, Archidekt, MTG Arena or MTGO. Paste the deck's Moxfield link below it to remember where it came from. |
| **From photos** | Photograph the physical cards and let Claude read them. Needs the API key from step 4. |

[WEB-APP.md](WEB-APP.md) walks through everything you can do with the deck once it is open.

## 3. Settings (optional)

deck-helper works without any settings. When you want to change something, put it in a settings file: plain text,
one `NAME=value` per line, lines starting with `#` are comments.

```bash
mkdir -p ~/.config/deck-helper
[ -e ~/.config/deck-helper/.env ] || install -m 600 .env.example ~/.config/deck-helper/.env
```

The second line creates the settings file from the example only if you don't have one yet, and makes it readable
only by you (`-m 600`). If the file already exists, for example from an earlier install, the line does nothing:
your settings are kept, and you edit that file. Either way, open `~/.config/deck-helper/.env` in a text editor to
change settings.

The file will hold your API key, and possibly a database password, so keep it private: if you create it another
way, run `chmod 600` on it.

`~/.config/deck-helper` is the default settings folder. If you have set `XDG_CONFIG_HOME` or
`DECKHELPER_CONFIG_DIR`, the folder is elsewhere: `./dh paths` prints it as `config_dir`, and that is where the
`.env` file belongs.

The file can live in either of two places, and both are read:

- `~/.config/deck-helper/.env`: outside the code folder, so it survives a fresh clone. Recommended.
- `.env` in the `deck-helper` folder. Git ignores it, so it is never committed.

If the same setting appears more than once, a variable set in your shell wins, then the `.env` in the
`deck-helper` folder, then the one in `~/.config/deck-helper`. A setting that is present but empty
(`DECKHELPER_DECKS_DIR=` with nothing after it) still counts at its level: it hides the same setting further down
the list and means "use the default". So leave the lines you don't use commented out. Settings are read when a
program starts, so restart the web app after changing them.

| Setting | What it does | Default |
|---|---|---|
| `ANTHROPIC_API_KEY` | Turns on the agent panel and photo reading (step 4). | not set: those two features are off, unless other Anthropic credentials are found (step 4) |
| `DECKHELPER_MODEL` | The Claude model the agent starts with. The panel can switch for each message. | `claude-sonnet-5-5` |
| `DECKHELPER_EFFORT` | How hard the agent thinks: `low`, `medium`, `high`, `xhigh` or `max`. Higher costs more. | `medium` |
| `DECKHELPER_DECKS_DIR` | Folder that holds your decks. | `~/.local/share/deck-helper/decks` |
| `DECKHELPER_CACHE_DIR` | Folder for cached card data. | `~/.cache/deck-helper` |
| `DECKHELPER_USER_AGENT` | How deck-helper names itself to the sites it fetches from (Scryfall, EDHREC, Commander Spellbook, Archidekt). | `deck-helper/0.3 (https://github.com/MrBubsters/deck-helper)` |
| `DECKHELPER_DATABASE_URL`, `DECKHELPER_OWNER` | Keep decks in PostgreSQL instead of files. See [DATABASE.md](DATABASE.md). | not set: decks are files |
| `MOXFIELD_USER_AGENT`, `MOXFIELD_USERNAME` | Only if Moxfield support has issued you an approved User-Agent string. Leave empty otherwise and use text import. | not set |

`./dh paths` shows which folders and settings files are in use:

```bash
./dh paths
```

If the standard `XDG_DATA_HOME`, `XDG_CACHE_HOME` or `XDG_CONFIG_HOME` variables are set, the defaults follow them.

**Write every folder setting as a full path from `/`**, such as `/home/you/mtg/decks`. deck-helper uses the value
exactly as written. A relative path (`./decks`, `decks`) means a different folder for each program, depending on
where it was started, so the web app, the command line, a service and an MCP server would each keep their own
decks. `~` is not expanded in a settings file either: `~/decks` there is a folder literally named `~`. This
applies to `DECKHELPER_DECKS_DIR`, `DECKHELPER_CACHE_DIR`, `DECKHELPER_CONFIG_DIR` and the `XDG_*` variables. In
`./dh paths`, every folder should start with `/`.

## 4. Turn on the AI features (optional)

Two features in the web app call Claude through Anthropic's API: the **Agent** panel (a chat that can read and edit
the open deck) and **reading cards from photos**. Both need an API key, and Anthropic bills that key for what
is used. Everything else in deck-helper is free and works without it.

1. Create a key in the [Claude Console](https://platform.claude.com) under API keys. While you are there, consider
   setting a monthly spend limit.
2. Add it to your settings file:

   ```bash
   ANTHROPIC_API_KEY=sk-ant-...
   ```

3. Restart the web app.

Open a deck and press **Agent**. If the panel says "The agent isn't configured yet", the line under it gives the
reason:

- A reason starting "Could not resolve authentication method" means no key was found. Check the file's location
  with `./dh paths` (it lists the settings files it read under `env_files`), that the line is not commented out,
  and restart.
- "No valid Claude API credentials were found." means a key was found and Anthropic rejected it. Check it for
  typos, or create a new one.
- "Model '...' was not found. Check DECKHELPER_MODEL." means the key works and `DECKHELPER_MODEL` is wrong.

The settings file is not the only place deck-helper looks. It uses any Anthropic credentials available to the
program, for example an `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` variable in the shell you start it from, or
a profile saved by `ant auth login`. So these features can be on without step 2, billed to those credentials. To
see whether they are on, look at the Agent panel, or run `curl -s http://127.0.0.1:8787/api/config` while the app
is running and read `"agent":{"available": ...}`.

The agent uses Claude Sonnet 5.5 unless you choose otherwise. The menu in the panel switches between Haiku 5.5
(fastest and cheapest), Sonnet 5.5 and Opus 5.5 (strongest) for your next message. The key stays on your computer:
the browser never receives it.

When the agent adds, removes or moves cards, the change is written to the deck's history with the reason it gave,
and by default it puts suggestions on the maybeboard rather than changing the main deck. The history does not
keep old versions of the plan: if the agent (or you) rewrites the plan, the previous text is gone.

## 5. Connect Claude Code or Claude Desktop (optional)

deck-helper includes an MCP server, which lets a Claude app on the same computer use deck-helper's tools: look up
and search cards, read and edit your decks, recommend cards, analyze, find combos. It needs no API key in
deck-helper, because the Claude app does the thinking.

**Claude Code**, from inside the `deck-helper` folder:

```bash
claude mcp add deck-helper -- node "$PWD/packages/mcp/src/main.ts"
```

**Claude Desktop**: open its `claude_desktop_config.json` (Settings → Developer → Edit Config) and add the server,
with the real path to your copy of deck-helper:

```json
{
  "mcpServers": {
    "deck-helper": { "command": "node", "args": ["/path/to/deck-helper/packages/mcp/src/main.ts"] }
  }
}
```

Restart Claude Desktop afterwards. If it cannot find `node` (common when Node was installed with nvm), replace
`"node"` with the full path that `command -v node` prints.

The MCP server and the web app edit the same decks, and both can run at once. An open deck page picks up outside
changes when you return to its browser tab.

That holds as long as both read the same settings. The Claude app starts the MCP server itself, and an app
started from the desktop does not see variables you `export` in a terminal. If you have moved your decks
(`DECKHELPER_DECKS_DIR`, `DECKHELPER_DATABASE_URL`, an `XDG_*` folder), set that in a settings file from step 3,
not in the shell, and write folders as full paths from `/` (a relative path points somewhere else for a program
started from another folder). Otherwise the MCP server will work on a different set of decks. To check, ask
Claude to list your decks and compare with the sidebar of the web app.

If you open the `deck-helper` folder itself in Claude Code, you don't need the MCP server: [CLAUDE.md](../CLAUDE.md)
teaches Claude to use the `./dh` command line, and the skills `/build-deck`, `/find-cards` and `/sync-moxfield`
run the common jobs.

## 6. The command line (optional)

`./dh` does most of what the web app does, from a terminal (deleting a deck and reading photos are only in the
web app). It prints JSON, which suits agents and scripts; many commands take `--brief` for readable output.

```bash
./dh --help                                             # the command groups
./dh deck --help                                        # the commands in one group
./dh deck list                                          # your decks
./dh deck show krenko-goblins --text                    # a deck as a plain decklist
./dh deck analyze krenko-goblins                        # curve, roles, issues, price
./dh deck combos krenko-goblins --brief                 # combos in the deck and one card away
./dh recommend --deck krenko-goblins --role draw --no-lands --brief
./dh search 't:goblin o:"create" id<=R' --brief         # any Scryfall search
```

A deck is named by its *slug*, the lowercase name `./dh deck list` shows (`krenko-goblins`); a unique part of it
is enough.

`./dh` works from any folder if you call it by its full path. To have `dh` on your PATH instead, run
`npm link -w @deck-helper/cli` once.

## Bringing decks in and publishing them

No deck site offers a supported way for other programs to write to it, so deck-helper is where the deck lives and
the sites are import sources and publish targets.

**From Archidekt.** Use **New / Import → Import URL**, or:

```bash
./dh deck import-url https://archidekt.com/decks/123456/my-deck
```

**From Moxfield, or any site or app that exports text.** Export the deck as plain text there and paste it into
**New / Import → Paste list**. From a terminal, save the text to a file and run:

```bash
./dh deck import decklist.txt --name "My Deck" --moxfield-id https://moxfield.com/decks/abc123
```

`--moxfield-id` is optional; it records the deck's Moxfield address so the Publish tab can link to it. Use `-`
instead of a file name to read the list from standard input.

**Publishing.** Open the deck's **Publish** tab (under **More**), press **Copy decklist**, and paste into the
deck's **Bulk Edit** on Moxfield or **Import** on Archidekt. Then press **Mark as synced**, so the tab can show
what has changed the next time. From a terminal, `./dh mox push <deck> --text-only` prints the same text.

Moxfield blocks programs it doesn't know, and deck-helper does not try to get around that.

## Updating

```bash
git pull
npm install
npm run build
```

Then restart the web app. Updating does not touch your decks or your settings files.

## Backing up and moving your decks

```bash
./dh store export ~/deck-backup-$(date +%F-%H%M%S)
```

This writes every deck, and every uploaded cover image, into a new folder of deck files, named with the date and
time. It works wherever your decks are kept.

**Always export into a folder that doesn't exist yet**, as the command above does. A deck that is already in the
destination folder is skipped, not updated, and the command still reports success, so exporting into an old
backup folder leaves the old copies in place. Check the output: `skipped` and `failed` must both be empty (`[]`).

**Back up while nothing is editing your decks.** Neither the export nor a copy of the folder freezes the decks
while it runs, so a deck renamed or a cover image replaced at that moment can be missing from the backup without
any error. Stop the web app (`Ctrl+C`), and any agent working on your decks, before you back up.

Unless you have set `DECKHELPER_DATABASE_URL`, your decks are already plain files: one JSON file per deck in the
decks folder (normally `~/.local/share/deck-helper/decks`), with cover images in its `covers` subfolder. Then
copying that folder is an equally good backup, and copying it to the same place on another computer moves your
decks there.

**Check before you rely on copying the folder.** Run `./dh paths` and look at `deck_store`:

- `"files"`: the decks are in the folder shown as `decks_dir`. Copy it.
- `"postgres"`: the decks are in the database. `decks_dir` is still printed, but it holds at most the files from
  before you moved to the database, so copying it would save an old state. Use `./dh store export`, or the
  database's own backups: [DATABASE.md](DATABASE.md#backups-and-going-back-to-files).

The cache holds only downloaded card data, so it needs no backup. To clear it, run `./dh cache`; the data is
fetched again as needed. Don't clear it by deleting the cache folder while deck-helper is running.

## Removing deck-helper

1. If you set up the home server, undo that first: [HOME-SERVER.md](HOME-SERVER.md#turning-it-off).
2. If you ran `npm link` in step 6 of this guide, remove the `dh` command: `npm uninstall -g @deck-helper/cli`.
3. If you connected a Claude app in step 5 of this guide, remove the server there: `claude mcp remove deck-helper`
   for Claude Code, or delete the `deck-helper` entry from Claude Desktop's config file.
4. Run `./dh paths` and note the folders it prints, in case you moved them.
5. Delete the `deck-helper` folder. This also deletes a `.env` settings file kept in it, and your decks if you
   pointed `DECKHELPER_DECKS_DIR` at a folder inside it: move out anything you want to keep.
6. If you don't want to keep your decks and settings, delete those folders too, with deck-helper and every
   program that uses it stopped. By default they are `~/.local/share/deck-helper` (decks), `~/.cache/deck-helper`
   (cached card data) and `~/.config/deck-helper` (settings), which hold nothing but deck-helper's files. **If you
   pointed a folder setting at a folder you also use for other things, do not delete the folder.** Remove only
   deck-helper's files from it: the deck `.json` files and the `covers` folder in the decks folder, the files
   whose names start with `http-v2.sqlite` in the cache folder, and `.env` in the settings folder.

## Troubleshooting

| What you see | What to do |
|---|---|
| The page says "UI not built" | Run `npm run build`, then start the app again. |
| `SyntaxError`, or an "Unknown file extension .ts" error, when starting | Your Node.js is too old. `node -v` must print 22.18 or newer. |
| `ERR_MODULE_NOT_FOUND` when starting | Run `npm install` in the `deck-helper` folder. |
| `EADDRINUSE` when starting | Something already uses port 8787, often a copy of deck-helper in another terminal. Stop it, or pick another port: `npm run web -- --port 9000`. |
| `npm install` warns that `esbuild` has install scripts | Harmless. The build works without them. |
| Agent panel: "The agent isn't configured yet" | Read the reason under it; [step 4](#4-turn-on-the-ai-features-optional) lists what each one means. With no key at all, set `ANTHROPIC_API_KEY` and restart the app. |
| Card images don't load | They come straight from Scryfall to your browser: check your internet connection, then reload. |
| Card data or prices look out of date | Scryfall data is cached for 7 days, EDHREC and combos for 1 day. `./dh cache` clears the cache. |
| "This server doesn't answer to that host name" | You opened the app by a name it doesn't know. On the same computer use `http://127.0.0.1:8787`; from other devices see [HOME-SERVER.md](HOME-SERVER.md). |
| `--host ... would let anyone on the network edit your decks without a login` | You asked the app to listen beyond this computer. That is the home-server setup: see [HOME-SERVER.md](HOME-SERVER.md). |
| Importing a Moxfield link says it "needs an approved User-Agent" | Expected: Moxfield refuses programs it doesn't know. Export the deck as text there and paste it instead. |
| A message about `DECKHELPER_OWNER` | Your settings point at a deck database that has accounts. See [DATABASE.md](DATABASE.md#accounts-and-owners). |
