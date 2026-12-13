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
- Every edit is a short "read, change, write" step on the server: it reads the deck as it is in the database at
  that moment, changes it and writes it back. So adding or removing different cards from two sites works, even from
  a page that has been open for a while.
- Every deck has a version that each save increases by one, and a write based on an older version is refused (HTTP
  409 in the web app, a `conflict` error for the agent). Because the read and the write are milliseconds apart,
  this only catches two edits to the same deck landing at the same instant. For a card edit the web app then
  reloads the deck and asks you to repeat it.
- **It does not protect an edit that replaces something whole.** Saving the plan, a block's purpose or the deck's
  name from a page that was opened before someone else changed it replaces their text without a warning. If two
  people edit the same deck, coordinate.

## 1. Set up the database server

Any PostgreSQL 13 or newer works. Only the deck-helper machines should be able to reach it on port 5432, so put
it on a private network or a VPN such as Tailscale or WireGuard, never on a public address.

With Docker on the database server, **edit two lines before you start it**: the password, and the address in
`ports`. `10.0.0.5` below stands for the database server's own address on the private network; replace it with
yours. Do not shorten the line to `"5432:5432"`: that publishes the database on every network interface, and ports
Docker publishes are not blocked by a host firewall such as `ufw`.

```yaml
# docker-compose.yml
services:
  db:
    image: postgres:17
    restart: unless-stopped
    environment:
      POSTGRES_DB: deckhelper
      POSTGRES_USER: deckhelper
      POSTGRES_PASSWORD: change-me     # replace with a long random password
    ports:
      - "10.0.0.5:5432:5432"           # replace 10.0.0.5 with this server's private address
    volumes:
      - ./pgdata:/var/lib/postgresql/data
```

```bash
chmod 600 docker-compose.yml     # it holds the password
docker compose up -d
```

Or with a distribution package (Debian/Ubuntu):

```bash
sudo apt install postgresql
sudo -u postgres createuser --pwprompt deckhelper      # asks for the new user's password; use a long random one
sudo -u postgres createdb --owner deckhelper deckhelper
# listen on the private network: in postgresql.conf set listen_addresses = 'localhost,10.0.0.5'
#   (10.0.0.5 stands for this server's private address)
# allow the app servers: in pg_hba.conf add a line per site, e.g.
#   host  deckhelper  deckhelper  10.0.0.0/24  scram-sha-256
sudo systemctl restart postgresql
```

With the package, also limit port 5432 to the deck-helper machines in the server's firewall.
deck-helper creates its tables on first connect; it needs no other setup.

## 2. Point each site at it

On every machine that runs deck-helper (prod, dev, your laptop), add to `.env` in the repo root or
`~/.config/deck-helper/.env`:

```bash
DECKHELPER_DATABASE_URL=postgres://deckhelper:change-me@db.example.lan:5432/deckhelper
```

The URL contains the database password, so that file must be readable only by you: `chmod 600` it (the command in
[Getting started](GETTING-STARTED.md#3-settings-optional) creates it that way).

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
3. Update the code on each of them (`git pull`, `npm install`, `npm run build`).
4. Start one site (or run `./dh store info`): it upgrades the tables in a single transaction.
5. Add your account and claim the decks (above), set `DECKHELPER_OWNER` where needed, then start the rest.

There is no downgrade. To go back, restore the dump from step 1 **into a new, empty database** (see
[Restoring a dump](#restoring-a-dump)) and point the older deck-helper at that. Restoring over the upgraded
database does not work.

## Backups and going back to files

A full dump of the database (decks, covers, accounts, sessions, usage), written so that only you can read it:

```bash
(umask 077; mkdir -p ~/deckhelper-dumps &&
  pg_dump -Fc -d 'postgres://deckhelper@db.example.lan:5432/deckhelper' -f ~/deckhelper-dumps/deckhelper-$(date +%F-%H%M%S).dump)
```

The URL is your `DECKHELPER_DATABASE_URL` **without the password**: `pg_dump` asks for it. Don't put the password
in the command, where it would stay in your shell history and show in the process list. For backups that run
unattended, PostgreSQL reads the password from a `~/.pgpass` file (mode 0600). `umask 077` makes the dump, and the
folder if it is new, readable only by you.

Decks as deck files:

```bash
./dh store export ~/deck-backup-$(date +%F-%H%M%S)     # one owner's decks + covers as deck files (DECKHELPER_OWNER)
dh-web export-decks you@example.com ~/deck-backup-$(date +%F-%H%M%S)   # the same, by account, from the server's admin commands
```

For a backup, always export into a folder that doesn't exist yet, as above. Both export commands skip a deck
that is already in the destination folder and still finish successfully, so an export into an old folder is not
a current copy. `--overwrite` doesn't make it one either: it replaces the decks that still exist but leaves
behind the files of decks you have since deleted or renamed, which a restore would bring back. An export into a
new folder is complete when nothing is reported as skipped ("already there") or failed.

`pg_dump` and `pg_restore` are PostgreSQL's own tools. Run them on a machine that has them, in the same major
version as the database server or newer. With the Docker setup above that can be the container itself, run on
the database server in the folder with `docker-compose.yml`:

```bash
(umask 077; mkdir -p ~/deckhelper-dumps &&
  docker compose exec -T db pg_dump -Fc -U deckhelper deckhelper > ~/deckhelper-dumps/deckhelper-$(date +%F-%H%M%S).dump)
```

A dump holds everyone's decks and login sessions: keep it private (mode 0600, never in a shared folder).

A dump is a consistent snapshot even while sites are running. The two deck-file exports are not: run them while
nothing is editing the decks (stop the sites, or accept that a deck renamed or a cover replaced during the export
can be missing from it).

### Restoring a dump

Restore into a new, empty database, never over the one in use. Restoring over an existing database can fail
part-way and leave a mixture, in particular after the upgrade to accounts, which replaced tables the older dump
expects with views of the same names.

The steps run **on the database server**, as the PostgreSQL administrator, so they don't depend on the network
access rules (which name only the `deckhelper` database). Copy the dump to that server first if it is elsewhere.
`DATE` stands for the date in the dump's file name.

1. Stop every site and client that uses the database. The renames in step 3 fail while anything is connected.
2. Create an empty database and restore into it. `--exit-on-error` stops at the first problem instead of carrying
   on with a partial restore.

   With the distribution package (a "could not change directory" warning is harmless):

   ```bash
   sudo -u postgres createdb --owner deckhelper deckhelper_restored
   sudo -u postgres pg_restore --exit-on-error -d deckhelper_restored < ~/deckhelper-dumps/deckhelper-DATE.dump
   ```

   With Docker, in the folder with `docker-compose.yml`:

   ```bash
   docker compose exec db createdb -U deckhelper deckhelper_restored
   docker compose exec -T db pg_restore --exit-on-error -U deckhelper -d deckhelper_restored < ~/deckhelper-dumps/deckhelper-DATE.dump
   ```

3. Swap the names, so the sites' `DECKHELPER_DATABASE_URL` and the access rules keep working unchanged. The
   database you are replacing is kept as `deckhelper_before_restore`.

   With the distribution package:

   ```bash
   sudo -u postgres psql -c 'ALTER DATABASE deckhelper RENAME TO deckhelper_before_restore;'
   sudo -u postgres psql -c 'ALTER DATABASE deckhelper_restored RENAME TO deckhelper;'
   ```

   With Docker:

   ```bash
   docker compose exec db psql -U deckhelper -d postgres -c 'ALTER DATABASE deckhelper RENAME TO deckhelper_before_restore;'
   docker compose exec db psql -U deckhelper -d postgres -c 'ALTER DATABASE deckhelper_restored RENAME TO deckhelper;'
   ```

4. Start one site and check `./dh store info`, then start the rest. Use the deck-helper version the dump was made
   with: a newer one upgrades the restored database again. Delete `deckhelper_before_restore` once you are sure
   you no longer need it.

### Going back to files

The decks folder (`decks_dir` in `./dh paths`) usually still holds the deck files from before the move, and an
export skips every deck that is already there. Exporting straight into it would leave you on those old copies.
Move the old folder out of the way first:

```bash
./dh paths                                           # note decks_dir; the commands below use the default
mv ~/.local/share/deck-helper/decks ~/.local/share/deck-helper/decks.before-database   # skip if there is no such folder
./dh store export ~/.local/share/deck-helper/decks
```

Check that the output lists every deck under `copied`, with `skipped` and `failed` both empty. Then remove
`DECKHELPER_DATABASE_URL` from the settings and restart `dh-web` / `dh-mcp`. `./dh store info` should now report
`"kind": "files"` and the same number of decks.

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
