# Keeping decks in a shared PostgreSQL database

By default deck-helper keeps each deck as a JSON file on the machine it runs on. Set `DECKHELPER_DATABASE_URL` and
it keeps them (and uploaded cover images) in PostgreSQL instead, so several deck-helper sites, for example a prod site and
a dev site, read and write the same decks. The CLI, the MCP server, the web app and the in-app agent all use the
same setting.

```
   prod site (dh-web) ─┐
   dev site  (dh-web) ─┼──>  PostgreSQL on its own server  (decks, deck_covers)
   dh / dh-mcp        ─┘
```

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
`postgres` driver) and check the connection:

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

## Backups and going back to files

```bash
./dh store export ~/deck-backup-$(date +%F)     # every deck + cover as deck files (same format as before)
pg_dump -Fc deckhelper > deckhelper.dump          # or a regular Postgres dump on the database server
```

To stop using the database, export to the decks dir, then remove `DECKHELPER_DATABASE_URL`.

## Tables

| Table | Columns |
|---|---|
| `decks` | `slug` (primary key), `data` (`json`: the deck file exactly as written), `version`, `updated_at` |
| `deck_covers` | `name` (primary key), `type` (image MIME type), `bytes`, `created_at` |

`data` is `json` rather than `jsonb` so the deck keeps its key order and `dh store export` writes the same bytes the
file store would.
