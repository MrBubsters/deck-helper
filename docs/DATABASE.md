# Keeping decks in a shared PostgreSQL database

By default deck-helper keeps each deck as a JSON file on the machine it runs on. Set `DECKHELPER_DATABASE_URL` and
it keeps them (and uploaded cover images) in PostgreSQL instead, so several deck-helper sites, for example a prod site and
a dev site, read and write the same decks. The CLI, the MCP server, the web app and the in-app agent all use the
same setting.

Most people don't need this: deck files are simpler, and one deck-helper on a [home server](HOME-SERVER.md)
already serves every device in the house. Use a database when two or more separate installs must edit the same
decks.

```mermaid
flowchart LR
  prod["prod site (dh-web)"] --> db[("PostgreSQL on its own server<br/>decks and covers;<br/>with accounts: users, sessions, usage")]
  dev["dev site (dh-web)"] --> db
  tools["dh and dh-mcp<br/>on any machine"] --> db
```

A deck-helper server that runs with accounts keeps its accounts, sessions and agent usage in the same database, so
a login works on every site that shares it.

**Both sites write to the same decks:** an edit on dev changes the deck on prod too. Use a separate database (and
`dh store export` / `dh store migrate` to copy decks between them) if you want dev to be a sandbox.

## How sites stay in sync

- Every read goes to the database, so a page load or API call always sees the latest decks.
- An open deck page re-reads the deck when its browser tab becomes visible again.
- Every deck has a version that each save increases by one. A save based on an older version is refused (HTTP 409 in the
  web app, a `conflict` error for the agent), so the dev and prod sites can't silently overwrite each other. The
  web app reloads the deck and asks you to repeat the edit. Edits are short "read, change, write" steps on the server,
  so a conflict only happens when two edits to the same deck land within milliseconds of each other.

## 1. Set up the database server

Any PostgreSQL 13 or newer works. With Docker on the database server:

```yaml
# docker-compose.yml
services:
  db:
    image: postgres:17
    restart: unless-stopped
    environment:
      POSTGRES_DB: deckhelper
      POSTGRES_USER: deckhelper
      POSTGRES_PASSWORD: change-me     # use a long random password
    ports:
      - "5432:5432"
    volumes:
      - ./pgdata:/var/lib/postgresql/data
```

```bash
docker compose up -d
```

Or with a distribution package (Debian/Ubuntu):

```bash
sudo apt install postgresql
sudo -u postgres psql -c "CREATE USER deckhelper WITH PASSWORD 'change-me';"
sudo -u postgres psql -c "CREATE DATABASE deckhelper OWNER deckhelper;"
# listen beyond localhost: in postgresql.conf set listen_addresses = '*'
# allow the app servers: in pg_hba.conf add a line per site, e.g.
#   host  deckhelper  deckhelper  10.0.0.0/24  scram-sha-256
sudo systemctl restart postgresql
```

Only let the prod and dev servers reach port 5432 (firewall, private network or VPN such as Tailscale/WireGuard).
deck-helper creates its tables on first connect; it needs no other setup.

## 2. Point each site at it

On every machine that runs deck-helper (prod, dev, your laptop), add to `.env` in the repo root or
`~/.config/deck-helper/.env`:

```bash
DECKHELPER_DATABASE_URL=postgres://deckhelper:change-me@db.example.lan:5432/deckhelper
```

Add `?sslmode=require` when the connection crosses a network you don't trust. Then run `npm install` (it installs the
`pg` driver) and check the connection:

```bash
./dh store info      # {"kind": "postgres", "location": "postgres://deckhelper@db.example.lan:5432/deckhelper", "decks": 0, ...}
```

Restart `dh-web` / `dh-mcp` after changing `.env`. The password never appears in `dh paths`, `/api/config` or messages.

## 3. Move the existing decks in

On the machine that has the deck files (run it once):

```bash
./dh store migrate                     # reads the decks dir (`dh paths`); decks the database has are skipped
./dh store migrate --from-dir /path/to/decks --overwrite   # another directory; replace what's there
```

The deck files are only read, never changed, and stay where they are. Keep them as a backup until you're happy.

## Accounts and owners

Every deck belongs to an owner: an account of the hosted web app, or no one. Decks moved in before any account
existed (step 3) have no owner. If you never run deck-helper with accounts, every deck stays unowned and this
section doesn't apply.

In the commands below, `dh-web` stands for `node apps/web/server/main.ts`, run in the `deck-helper` folder on a
machine whose settings include `DECKHELPER_DATABASE_URL`. Once the database has accounts:

- Give the unowned decks to your account (once, after `dh-web users add you@example.com --admin`):

  ```bash
  dh-web users claim-decks you@example.com    # a deck whose name you already use stays unowned, nothing is overwritten
  ```

- The CLI, the MCP server and a no-login `dh-web` must say whose decks to use. Without it, the MCP server and
  `dh-web` refuse to start, and the CLI refuses each deck command (it opens the store per command). One that was
  already running when the first account was added refuses its deck calls from then on, until it is restarted with:

  ```bash
  DECKHELPER_OWNER=you@example.com           # in .env next to DECKHELPER_DATABASE_URL
  ```

`dh-web users list` shows how many decks each account has, and how many have no owner.

## Upgrading to accounts

The first deck-helper that kept decks here (before accounts) read every deck in the database, whoever's it is. The
upgrade to accounts moves the decks into new tables and leaves the old table names as views that raise an error.
So once one site has upgraded, a site still running the old version stops working ("this deck database has accounts
now: update deck-helper on this site") instead of showing or deleting everyone's decks. Upgrade every site together:

1. `pg_dump` the database (see Backups below).
2. Stop every site and client that uses the database: each `dh-web`, MCP server, and anything that runs `./dh`.
3. Update the code on each of them (`git pull`, `npm install`).
4. Start one site (or run `./dh store info`): it upgrades the tables in a single transaction.
5. Add your account and claim the decks (above), set `DECKHELPER_OWNER` where needed, then start the rest.

There is no downgrade: to go back, restore the dump from step 1.

## Backups and going back to files

```bash
pg_dump -Fc deckhelper > deckhelper-$(date +%F).dump   # everything: decks, covers, accounts, sessions, usage
./dh store export ~/deck-backup-$(date +%F-%H%M%S)     # one owner's decks + covers as deck files (DECKHELPER_OWNER)
dh-web export-decks you@example.com ~/deck-backup-$(date +%F-%H%M%S)   # the same, by account, from the server's admin commands
```

Both export commands skip a deck that is already in the destination folder and still finish successfully, so
export into a folder that doesn't exist yet (as above), or pass `--overwrite`. The export is complete when nothing
is reported as skipped ("already there") or failed.

Restore a dump with `pg_restore --clean -d deckhelper deckhelper-<date>.dump`. A dump holds everyone's decks and
login sessions: keep it private (mode 0600, never in a shared folder).

To stop using the database, export to the decks dir, then remove `DECKHELPER_DATABASE_URL`.

## Tables

deck-helper creates and upgrades its tables when it connects (a version per part is kept in `deck_helper_meta`). A
database made by an older deck-helper is upgraded in place; one made by a newer deck-helper is refused, so update every
site together.

| Table | Columns |
|---|---|
| `owned_decks` | `owner_id` + `slug` (primary key), `data` (`json`: the deck file exactly as written), `version`, `updated_at` |
| `owned_deck_covers` | `owner_id` + `name` (primary key), `type` (image MIME type), `bytes`, `created_at` |
| `decks`, `deck_covers` | views that raise an error: the first release's names, kept so its sites can't touch the decks (see "Upgrading to accounts") |
| `deck_helper_meta` | `key`, `value`: schema versions |
| `agent_usage` | hosted mode: one row per agent API call (user, tokens, estimated cost) |
| `login_limits` | hosted mode: recent login tries and login emails (bucket, key such as an email or client address, time), so every site counts the login limits together; older than a day is deleted |
| `user`, `session`, `account`, `verification` | hosted mode: accounts and logins (better-auth) |

`owner_id` is the account's id, or `''` for no owner. `data` is `json` rather than `jsonb` so the deck keeps its key
order and `dh store export` writes the same bytes the file store would.
