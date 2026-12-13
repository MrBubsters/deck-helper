# Deploying deck-helper as a public website

This guide moves deck-helper and your decks from your computer to a Linux server and puts them at an HTTPS
address you and the people you invite can open from anywhere. Everyone logs in with a code emailed to an address
you have allowlisted, and sees only their own decks. The in-app agent runs on one Anthropic API key, capped at a
monthly amount you choose. The key stays on the server, out of reach of the browser, of the people using the site,
and of the other programs on the machine.

It assumes a Debian or Ubuntu server with systemd that you reach over SSH and can `sudo` on, and a domain
name you control. Commands marked **(laptop)** run on your computer; all others run on the server.
Replace `deck.example.com` with your domain and `server` with your SSH host everywhere.

## How it is protected

Each layer works on its own, so one mistake doesn't expose everything.

| Layer | What it does |
|---|---|
| **Invite-only login** (`apps/web/server/accounts.ts`, `auth.ts`) | Every page and API call needs a session, except the login pages. Only emails you add with `dh-web users add` can log in; there is no sign-up. Someone types their email and gets an 8-digit code (stored hashed, valid 10 minutes, 3 tries). An address that isn't allowlisted gets the same pages and the same limits, but no email is sent, so nothing tells anyone who has access. Sessions are [better-auth](https://www.better-auth.com)'s signed `__Host-` cookies (`HttpOnly`, `Secure`, `SameSite=Strict`, no `Domain`, so a sibling subdomain can't set or replace them), checked against the database on every request, valid 14 days. Removing someone ends their sessions at once. |
| **Guessing and flooding limits** | Per client address (an IPv6 /64 counts as one): 10 code requests or checks per 15 minutes. Per email: 3 codes per 15 minutes and 10 per day; 10 wrong codes per day, after which the addresses that sent wrong codes for that email are paused for it for up to 24 hours and the log shows a `SECURITY:` line. A successful login clears that email's wrong-code count. Everyone together: 50 wrong codes per hour (`DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR`), after which the addresses that sent wrong codes are paused for up to an hour, and 80 login emails per day (`DECKHELPER_MAIL_DAILY_LIMIT`, under Resend's free 100). The wrong-code pauses never hold back an address that sent no wrong code, so a stranger who knows a member's email can't lock the member out. Guessing stays hopeless: an email gets at most 10 codes a day with 3 tries each, and past its 10th wrong code each guess needs a new address. Even an attacker with endless addresses gets at most 30 guesses a day at 100 million possible codes (about 1 in 9,000 per member per year); one address gets 10 a day (about 1 in 27,000 per year). 50 wrong codes an hour suits an alpha with a few members; raise it as the member count grows. Failed codes are logged with the address. The counts are kept in the database (`login_limits`), so every site sharing it (prod and dev) counts together and a restart doesn't clear them. |
| **Host check** | The server answers only to its public host name (and loopback names and IP addresses); any other `Host` gets a 421. This stops DNS rebinding, where a website points its own name at the server's address. |
| **Safe card text filter** | The recommendation `text` filter is plain words with `a\|b` and `a.*b`, matched in linear time; it is never run as a regular expression, so no request can tie up the server with a slow pattern. |
| **Each user sees only their own decks** | Every request runs against the signed-in user's decks only; every database query is limited to their account. Deck code that runs outside a signed-in request fails instead of falling back to some default. A test drives every API route and every agent tool as one user against another user's deck. Agent chats belong to the user who opened them, and server paths are shown to admins only. |
| **Cross-site protection** | Every request that changes something must come from the app's own pages (`Sec-Fetch-Site` and `Origin` checks), so another website can't edit decks through a logged-in browser. |
| **Security headers** | A strict Content-Security-Policy (scripts, styles and API calls only from the site itself), no framing, HSTS, `nosniff`, `noindex`, and `no-store` caching for deck data. |
| **Startup refuses unsafe setups** | `--require-auth` stops the server unless the database, the session secret, the public address and email are all configured. Without accounts, the server refuses any address but `127.0.0.1` unless you pass `--no-auth`. |
| **HTTPS reverse proxy** (Caddy or nginx) | The only way in. The app listens on `127.0.0.1:8787`, which the internet can't reach. |
| **systemd sandbox** (`deploy/deck-helper.service`) | The app runs as an unprivileged `deckhelper` user that can write only its home and cache folders (accounts and decks are in PostgreSQL). The rest of the system is read-only; `/home`, `/root`, `/srv`, `/var/www`, `/var/backups`, `/etc/deck-helper` and other users' processes are invisible. There are no Linux capabilities, a system-call filter applies, the cloud metadata address is blocked, and memory is capped. |
| **Secrets file** | The Anthropic key, the Resend key and the session-signing secret are in `/etc/deck-helper/deck-helper.env`, readable only by root. systemd reads it before dropping privileges, so even the app's own user can't read the file. Nothing the app can write is read back as configuration, so code that once broke in can't plant settings (such as a different API address) that would capture a rotated key. The keys are never sent to the browser: no API route returns them, and the in-app agent has no tool that reads files or the environment. |
| **Anthropic-side limits** | A dedicated workspace with a monthly spend limit and an expiring key (step 1). The spend limit is the shared agent budget: when it's reached, everyone sees "the shared agent budget for this month is used up" until it resets, and deck editing keeps working. |

## 1. Protect the API key at Anthropic (do this first)

The goal is that a leaked key can't do much damage, and that the agent can't spend more than you choose. In the
[Claude Console](https://platform.claude.com):

1. **Create a workspace just for this app** (Settings → Workspaces → Create), for example `deck-helper`.
2. **Set a monthly spend limit on it**: [Spend limits](https://platform.claude.com/spending/spend-limits) → Workspace limits →
   choose `deck-helper` → Set limit. This is the **shared budget for everyone's agent use**, for example $20. Add an email
   notification at about half of it.
3. **Optional: lower its rate limits**: [Rate limits](https://platform.claude.com/spending/rate-limits) → Workspace `deck-helper`.
4. **Create a key scoped to that workspace only**: [API keys](https://platform.claude.com/keys/api-keys) → Create key, Scope =
   `deck-helper`, with an **expiration** (for example 90 days; Anthropic emails you before it expires). Don't reuse a key
   from another project, and don't give this key to any other app.
5. **Optional: IP allowlisting (beta)**: Settings → Security → IP allowlist limits where your organization's keys work.
   It applies to the **whole organization** and to the Console itself, so list every address you use the API from
   (this server, your home, CI) and keep "Allow admins to access this settings page from any IP address" selected.
   Skip it if your home address changes often.

Keep the key somewhere safe (a password manager) until step 5. Don't paste it into chat, tickets or shell commands.

## 2. Set up email for login codes (Resend)

Login codes go out through [Resend](https://resend.com). Its free plan allows 100 emails a day and 3,000 a month,
far more than a group of friends logging in every two weeks needs.

1. Create a Resend account and **add a sending domain**. Resend recommends a subdomain, such as `mail.example.com`,
   so this app's sending reputation is kept apart from your main domain's.
2. **Add the DNS records Resend shows** (they make your codes pass SPF and DKIM checks instead of landing in spam),
   then wait for the domain to show as verified.
3. **Create an API key** with the narrowest permission that can send email, **restricted to that domain**.
   Whoever has this key can send email as that domain, so treat it like the Anthropic key.

Keep the key for step 5. The sender address will be something like `deck-helper <login@mail.example.com>`.

## 3. Prepare the server

Keep the system patched, and allow SSH by key only:

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y unattended-upgrades git rsync curl
sudo dpkg-reconfigure -plow unattended-upgrades
```

In `/etc/ssh/sshd_config`, check for `PasswordAuthentication no` and `PermitRootLogin no`, then `sudo systemctl reload ssh`.
Test a new SSH session before closing the current one.

**Firewall.** Only SSH, HTTP and HTTPS need to be open for deck-helper. This server runs other apps, so first list
what is listening and what those apps need:

```bash
sudo ss -ltnp          # every listening TCP port and its program
sudo ufw status        # is a firewall already on?
```

If ufw is off and you turn it on, allow every port your other apps need **before** `ufw enable`, or they go offline:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
# sudo ufw allow <port>/tcp   for each port your other apps need from the internet
sudo ufw enable
```

Port 8787 needs no rule: the app binds it to `127.0.0.1` only. (Docker-published ports bypass ufw, but this
guide doesn't use Docker.)

**Node.js 22.18 or newer**, installed system-wide (not with nvm under a home folder, which the sandbox hides):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
less /tmp/nodesource_setup.sh            # read it before running it as root
sudo bash /tmp/nodesource_setup.sh && sudo apt install -y nodejs
node -v && command -v node               # expect v22.18+ and /usr/bin/node
```

## 4. Create the service user and folders, get the code and build it

```bash
sudo useradd --system --home-dir /var/lib/deck-helper --shell /usr/sbin/nologin deckhelper
sudo install -d -o deckhelper -g deckhelper -m 0700 /var/lib/deck-helper
sudo install -d -o root -g root -m 0700 /etc/deck-helper
sudo install -d -o "$USER" -g "$USER" -m 0755 /opt/deck-helper
```

- `/opt/deck-helper` holds the code. It is owned by **you**, not by `deckhelper`, so a compromised app can't modify its own code.
- `/var/lib/deck-helper` is the service's home. Only `deckhelper` can read it. Accounts, sessions, everyone's decks and
  agent usage are in the PostgreSQL database, set up as in [DATABASE.md](DATABASE.md) step 1 (on this machine or
  another one; the dev site can share it).
- `/etc/deck-helper` holds the secrets. Only root can read it.

The repository is private, so give the server a **read-only deploy key**:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/deck-helper-deploy -N "" -C "deck-helper deploy key"
cat ~/.ssh/deck-helper-deploy.pub
```

On GitHub, open the repository's Settings → Deploy keys → Add deploy key, paste the public key, and leave **Allow write
access unchecked**. Then:

```bash
cat >> ~/.ssh/config <<'EOF'
Host github-deck-helper
  HostName github.com
  User git
  IdentityFile ~/.ssh/deck-helper-deploy
  IdentitiesOnly yes
EOF
git clone github-deck-helper:MrBubsters/deck-helper.git /opt/deck-helper
cd /opt/deck-helper && npm ci && npm run build
```

There must be **no `.env` file in `/opt/deck-helper`**: secrets go only in `/etc/deck-helper` (next step).
`deploy/update.sh` refuses to run if one appears.

## 5. Set the secrets

Create the secrets file, readable only by root, and edit it with `sudoedit` (so the keys don't land in shell history):

```bash
openssl rand -base64 32                 # the session-signing secret, for the file below
sudo install -o root -g root -m 0600 /dev/null /etc/deck-helper/deck-helper.env
sudoedit /etc/deck-helper/deck-helper.env
```

```ini
ANTHROPIC_API_KEY=sk-ant-...the key from step 1...
RESEND_API_KEY=re_...the key from step 2...
DECKHELPER_MAIL_FROM=deck-helper <login@mail.example.com>
DECKHELPER_AUTH_SECRET=...the line openssl printed...
DECKHELPER_PUBLIC_URL=https://deck.example.com
DECKHELPER_USER_AGENT=deck-helper/0.3 (personal deckbuilding tool)
# Optional:
# DECKHELPER_MODEL=claude-sonnet-5-5     the agent's default model (everyone can pick any of the three)
# DECKHELPER_SESSION_DAYS=14
# DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR=50   wrong codes from everyone together before guessers are paused; raise with more members
```

The database address goes in a file of its own, so the admin commands below can read it without the other secrets:

```bash
sudo install -o root -g root -m 0600 /dev/null /etc/deck-helper/database.env
sudoedit /etc/deck-helper/database.env
```

```ini
DECKHELPER_DATABASE_URL=postgres://deckhelper:...password...@db.example.lan:5432/deckhelper
```

Check: `sudo ls -l /etc/deck-helper/` shows `-rw------- root root` for both files.

The server commands below run as the service user against the database. Save typing with a function in your
`~/.bashrc` on the server. It reads only the database address, as root, and passes it in the environment (never on a
command line, where `ps` would show it):

```bash
dh-web() {
  sudo bash -c 'set -a; . /etc/deck-helper/database.env; exec runuser -u deckhelper -- env DECKHELPER_CONFIG_DIR=/etc/deck-helper/no-config node /opt/deck-helper/apps/web/server/main.ts "$@"' dh-web "$@"
}
```

## 6. Create your account and move your decks

Allowlist yourself as the admin:

```bash
dh-web users add you@example.com --admin
```

**If your decks are already in this database** (you moved them in with `dh store migrate`, see
[DATABASE.md](DATABASE.md)), they have no owner yet. Give them to your account, and skip the rest of this step:

```bash
dh-web users claim-decks you@example.com    # "gave 17 decks to you@example.com: ..."
```

From then on, `dh` and `dh-mcp` on your laptop (and a no-login `dh-web` on the dev site) need
`DECKHELPER_OWNER=you@example.com` next to `DECKHELPER_DATABASE_URL`; they refuse to start without it.

**Otherwise (decks are files on your laptop):** stop the local web app (and anything else editing decks) so nothing changes mid-copy, then send the decks to
a staging folder in your server home:

```bash
dh paths                                                    # shows decks_dir; normally ~/.local/share/deck-helper/decks
rsync -a ~/.local/share/deck-helper/decks/ server:deck-import/
```

On the server, hand the staging copy to the service user, import it into your account, and remove the copies:

```bash
sudo install -d -o deckhelper -g deckhelper -m 0700 /var/lib/deck-helper/import
sudo rsync -a --chown=deckhelper:deckhelper ~/deck-import/ /var/lib/deck-helper/import/
dh-web import-decks /var/lib/deck-helper/import --owner you@example.com    # "17 copied, 0 already there, 0 failed"
sudo rm -rf /var/lib/deck-helper/import ~/deck-import
dh-web users list                                           # your account, with the right deck count
```

Each deck keeps its slug, cards, notes, blocks, history and uploaded cover. Running the import again skips decks that are
already there. The cache (`~/.cache/deck-helper`) doesn't need to move.

**(laptop)** Once the site works (step 9), stop using the laptop copy so the two don't drift apart. Rename it and keep it as a
backup: `mv ~/.local/share/deck-helper/decks ~/.local/share/deck-helper/decks.moved-to-server`.

## 7. Run it as a service

```bash
sudo cp /opt/deck-helper/deploy/deck-helper.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now deck-helper
journalctl -u deck-helper -n 20 --no-pager
```

The log must say `accounts: on, decks in postgres://deckhelper@db.example.lan:5432/deckhelper (client address from X-Forwarded-For)`.
If it names a missing setting instead, fix the secrets file and run `sudo systemctl restart deck-helper`.
If `command -v node` isn't `/usr/bin/node`, change the `ExecStart=` line in the unit to match first.

Check the sandbox: `systemd-analyze security deck-helper` should end with an overall exposure level of about
**1.4 OK** (lower is safer). A much higher score means the unit file wasn't installed as written.

## 8. HTTPS reverse proxy

Point DNS at the server first: an `A` record (and `AAAA` for IPv6) for `deck.example.com` with the server's public address.

Use the reverse proxy your other apps already use: two programs can't both own ports 80 and 443.

**Caddy** 2.6 or newer (gets and renews certificates by itself):

```bash
sudo apt install -y caddy        # if it isn't installed yet; `caddy version` must be 2.6+
# add the site block from /opt/deck-helper/deploy/Caddyfile to /etc/caddy/Caddyfile, with your domain
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

**nginx**:

```bash
sudo apt install -y certbot python3-certbot-nginx     # if they aren't installed yet
sudo certbot certonly --nginx -d deck.example.com      # certificate first: the site file below refers to it
sudo cp /opt/deck-helper/deploy/nginx.conf /etc/nginx/sites-available/deck-helper   # then set your domain in it
sudo ln -s /etc/nginx/sites-available/deck-helper /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Two settings in those files matter for security; keep them if you write your own config:
- **The `Host` header passes through unchanged.** The app compares it to the browser's `Origin` to block cross-site writes.
- **`X-Forwarded-For` is replaced, not appended to.** The app reads the client address from it for login limits.

## 9. Verify from outside

**(laptop)** Each of these must give the answer shown:

```bash
curl -sI https://deck.example.com/ | head -3            # 302, location: /login?next=%2F
curl -s https://deck.example.com/api/decks              # {"error":"unauthorized",...}
curl -s -m 5 http://<server-ip>:8787/ ; echo "exit $?"  # fails (connection refused or timeout): the app isn't exposed
curl -sI http://deck.example.com/ | head -2             # redirect to https://
curl -sI https://deck.example.com/login | grep -iE "content-security-policy|strict-transport|x-frame"
```

Then in a browser: open the site, type your email, enter the code from your inbox, open a deck, make an edit, and log
out with the button at the bottom of the sidebar. After logging out, refreshing must show the login page again. Try an
address you haven't added: the page looks the same, and no email arrives.

## Everyday use

- **Inviting someone:** `dh-web users add friend@example.com`, then tell them the site's address. They type their email and
  get a code; their deck list starts empty. `dh-web users list` shows everyone, their deck counts and when they were last seen.
- **Removing someone:** `dh-web users remove friend@example.com` ends their sessions at once. While they still have decks it
  refuses and tells you how to save them first (`dh-web export-decks friend@example.com <dir>`); then add `--delete-decks`.
- **Making someone an admin** (sees server paths in the app): `dh-web users role friend@example.com admin`.
- **Who is using the agent budget:** `dh-web usage` (this month) or `dh-web usage --month 2026-12`: API calls, tokens and an
  estimated cost per user. The Console has the exact figure; the workspace spend limit is what stops spending.
- **Logging in:** sessions last 14 days (`DECKHELPER_SESSION_DAYS`) and survive restarts and updates. To log out
  **everyone** at once, put a new `DECKHELPER_AUTH_SECRET` in the secrets file and restart.
- **Updating:** `cd /opt/deck-helper && ./deploy/update.sh` (fast-forwards to `main`, installs, runs the
  typecheck and tests, builds, restarts). If a check fails it goes back to the version it had and does not restart.
- **Logs:** `journalctl -u deck-helper -f`. Failed codes show as `deck-helper: failed login code for "<email>" from "<address>"`:
  `journalctl -u deck-helper | grep "failed login"`. Email delivery problems show as `Resend refused a login email`.
- **The `dh` CLI and Claude Code's MCP server** work on the same database from any machine that can reach it: set
  `DECKHELPER_DATABASE_URL` and `DECKHELPER_OWNER=you@example.com` in their `.env` (see [DATABASE.md](DATABASE.md)).
  They see only that account's decks, and a save from a stale copy is refused instead of overwriting a web edit.

### Backups

Accounts, sessions, decks and usage all live in the PostgreSQL database. Back it up nightly on the **database server**
with `pg_dump`, keeping 30 days (root's crontab there, `sudo crontab -e`; with Docker, run it through
`docker compose exec -T db`):

```cron
15 3 * * * install -d -m 0700 /var/backups/deckhelper && runuser -u postgres -- pg_dump -Fc deckhelper > /var/backups/deckhelper/deckhelper-$(date +\%F).dump && chmod 0600 /var/backups/deckhelper/*.dump && find /var/backups/deckhelper -name 'deckhelper-*.dump' -mtime +30 -delete
```

The dumps sit on the same disk, so copy one off the server now and then. A dump holds everyone's decks and login
sessions, so keep it as private as the server.

To restore: `sudo systemctl stop deck-helper` on every site that uses the database, then
`pg_restore --clean -d deckhelper deckhelper-<date>.dump`, and start the sites again.

## If something goes wrong

- **You think the Anthropic key leaked:** in the Console, **Disable** the key on the API keys page, create a new one
  scoped to the `deck-helper` workspace, put it in `/etc/deck-helper/deck-helper.env` with `sudoedit`, and
  `sudo systemctl restart deck-helper`. Check the workspace's usage page for spending you don't recognize.
- **You think the Resend key leaked:** delete it in Resend (someone could send email as your sending domain), create a new
  one, put it in the secrets file and restart.
- **You think the session secret leaked:** put a new `DECKHELPER_AUTH_SECRET` in the secrets file and restart. Everyone is
  logged out and logs in again with a code.
- **Someone's email account was taken over:** whoever reads their inbox can log in as them. `dh-web users remove` them
  (export their decks first) until they have their email back.
- **No login codes arrive:** check `journalctl -u deck-helper | grep -i -e resend -e SECURITY`. Usual causes: the domain
  isn't verified in Resend, `DECKHELPER_MAIL_FROM` uses a different domain than the verified one, the server's own cap of
  80 emails a day was reached (a `SECURITY: 80 login emails` line), or the free plan's 100 emails a day ran out. Codes
  also land in spam if the DNS records are missing. People who are already logged in keep working meanwhile.
- **"Too many tries" or "too many wrong codes":** these only reach an address that has been trying a lot or sending
  wrong codes; anyone else logs in as usual. Wait it out: at most 15 minutes for too many tries, up to an hour once
  wrong codes from everyone together pass `DECKHELPER_LOGIN_WRONG_CODES_PER_HOUR` (a `SECURITY: wrong login codes from
  everyone together` line), and up to 24 hours for an email that got 10 wrong codes in a day (a `SECURITY: 10 wrong
  codes for ...` line with the address: someone may be guessing that person's codes). If members trip the hourly
  limit through honest typos, raise it. Browsers that are already logged in keep working meanwhile. The counts are
  in the database (shared by every site on it), so a restart doesn't clear them; to clear them all at once, run
  `DELETE FROM login_limits;` on the database.
- **A 421 "doesn't answer to that host name":** the request's host isn't `DECKHELPER_PUBLIC_URL`'s. Check that the
  proxy passes the original `Host` (Caddy does by default; nginx needs `proxy_set_header Host $host`) and that the
  public URL is the address people type.
- **"The shared agent budget for this month is used up":** the workspace spend limit was reached. Raise it in the Console,
  or wait for the next month. `dh-web usage` shows who used it.
- **Login works but every page bounces back to the login page:** the site isn't on HTTPS (the cookie is HTTPS-only), or
  the proxy doesn't pass the `Host` header.
- **Edits fail with "Cross-site request refused":** the proxy changes the `Host` header. Pass it through unchanged (step 8).

## What this does and doesn't protect against

It protects against people on the internet who find the site: they can't log in without an allowlisted inbox, can't read
or change anyone's decks, can't reach the agent, and can't get the API key, whose spending is capped by the workspace
limit in any case. People you invite see and change only their own decks. It also protects against malicious websites
visited while logged in. If a bug in deck-helper were ever used to run code in it, the sandbox keeps that code from
modifying deck-helper's own code, writing anywhere but deck-helper's data, reading the secrets file or home folders,
seeing other processes, gaining privileges, or reaching the cloud metadata service.

The sandbox has limits you should know about:
- **Files:** the system is read-only to deck-helper but still *readable* where normal permissions allow. Keep your other
  apps' data folders closed to other users (mode `0700` or `0750`), or add them to `InaccessiblePaths=` in the unit.
- **Network:** deck-helper must reach the internet and accept connections on `127.0.0.1`, so it can also connect to
  other services on this machine. Make sure your databases and admin ports require a password, as they should anyway.

Things the people you invite should know:
- **You can read their decks.** You run the server and hold the database.
- **Their email is their login.** Anyone who can read their inbox can log in as them.

It can't protect against:
- **Someone who gets root on the server**, for example through another app running as root. Root can read any file and
  any process's memory, including the keys. Run your other apps as their own unprivileged users too. The spend limit,
  key expiration and optional IP allowlist (step 1) cap the damage.
- **A compromised laptop, browser or email account.** For a second factor, put an identity-aware proxy in front of the
  site, such as Cloudflare Access (with Cloudflare Tunnel, so the server needs no open ports at all) or Tailscale (private
  access only). The app's own login stays on behind either.
