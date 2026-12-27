# Running deck-helper in Docker

CI builds a Docker image of the web app and publishes it to GitHub's registry; your server pulls and runs it.
This is an alternative to the systemd setup in [DEPLOYMENT.md](DEPLOYMENT.md), which also explains the login
system, the Anthropic and Resend keys, and what the protections cover.

## What CI does

`.github/workflows/checks.yml` runs on every pull request and every push to `main`:

1. Typecheck, tests and UI build on Node 22 and 24.
2. Builds the image and runs `deploy/docker/smoke-test.sh` on it: it refuses to start without accounts, serves
   the UI in local mode, and in hosted mode (with PostgreSQL) requires a login.
3. On a push to `main` or a `v*` tag, if 1 and 2 passed, publishes `ghcr.io/mrbubsters/deck-helper` for
   `amd64` and `arm64` (the smoke test runs on `amd64` only).

| Tag | Which build |
|---|---|
| `latest` | the newest `main` |
| `sha-1a2b3c4` | one commit, for pinning or rolling back |
| `1.2.3` | the git tag `v1.2.3` |

Nothing connects to your server: you choose when it updates. No repository secrets are needed.

## Deploy on your server

You need Docker with the compose plugin, and for the public setup a domain name, a reverse proxy and a
[Resend](https://resend.com) account (DEPLOYMENT.md steps 1, 2 and 8).

Copy the two files the server needs (**from your computer**, in this repository):

```bash
ssh server mkdir -p deck-helper
scp deploy/docker/compose.yaml deploy/docker/env.example server:deck-helper/
```

**On the server:**

```bash
cd ~/deck-helper
install -m 600 env.example .env
nano .env                                  # fill in the required settings
docker compose pull
docker compose up -d --wait
docker compose exec app dh-web users add you@example.com --admin
```

The app listens on `127.0.0.1:8787` only. Put your HTTPS reverse proxy in front of it with
`deploy/Caddyfile` or `deploy/nginx.conf` (DEPLOYMENT.md step 8), then check it as in step 9.

If `docker compose pull` says `denied`, the package is private. Either make it public (GitHub → the package →
Package settings → Change visibility), or log in once with a token that has only `read:packages`:
`docker login ghcr.io -u <your GitHub name>`.

### Without accounts, for one person

`compose.local.yaml` has no login and keeps decks as files in a volume. Copy it to the server, then:

```bash
docker compose -f compose.local.yaml up -d --wait
```

It is reachable from the server itself only. Open it from your computer through SSH
(`ssh -L 8787:127.0.0.1:8787 server`, then <http://localhost:8787>). Don't publish the port to a network:
anyone who reaches it can edit your decks. For the in-app agent, put `ANTHROPIC_API_KEY=...` in a `.env` file
(mode 600) next to it.

### Without the registry

Build on your computer and send the image over SSH. Both machines must have the same CPU architecture:

```bash
docker build -t deck-helper:local .
docker save deck-helper:local | gzip | ssh server docker load
```

Then set `DECKHELPER_IMAGE=deck-helper:local` in the server's `.env` and skip `docker compose pull`.
In a checkout of the repository on the server, `docker compose -f deploy/docker/compose.yaml up -d --build`
builds there instead (its `.env` goes in `deploy/docker/`).

## Everyday use

Run these in the folder with `compose.yaml`. For the local setup, add `-f compose.local.yaml`.

- **Update:** `docker compose pull && docker compose up -d --wait`
- **Roll back:** set `DECKHELPER_IMAGE=ghcr.io/mrbubsters/deck-helper:sha-...` in `.env`, then
  `docker compose up -d --wait`.
- **Logs:** `docker compose logs -f app`
- **Accounts and usage:** `docker compose exec app dh-web users list`, `... dh-web usage`
- **Import deck files** (copy the folder to the server first; it must be readable by user ID 1000):
  `docker compose run --rm -v "$PWD/decks:/import:ro" app dh-web import-decks /import --owner you@example.com`
- **Back up** the database (accounts, decks, usage):
  `(umask 077; docker compose exec -T db pg_dump -Fc -U deckhelper deckhelper > deckhelper-$(date +%F).dump)`.
  Restoring: [DATABASE.md](DATABASE.md).
  In the local setup the decks are in the `data` volume instead:
  `(umask 077; docker compose -f compose.local.yaml exec -T app tar -C /data -cz decks > decks-$(date +%F).tar.gz)`

`docker compose down` keeps your data. `docker compose down -v` **deletes** it.
