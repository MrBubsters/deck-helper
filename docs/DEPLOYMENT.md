# Deploying deck-helper as a public website

This guide moves deck-helper and your decks from your computer to a Linux server and puts them at an HTTPS
address you can open from anywhere. Only you can log in. The Anthropic API key stays on the server, out of
reach of the browser, of anyone without your password, and of the other programs on the machine.

It assumes a Debian or Ubuntu server with systemd that you reach over SSH and can `sudo` on, and a domain
name you control. Commands marked **(laptop)** run on your computer; all others run on the server.
Replace `deck.example.com` with your domain and `server` with your SSH host everywhere.

## How it is protected

Each layer works on its own, so one mistake doesn't expose everything.

| Layer | What it does |
|---|---|
| **Login** (`apps/web/server/auth.ts`) | Every page and API call needs a session, except the login page. The password is stored only as a scrypt hash. Sessions are random 256-bit tokens sent in an `HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-` cookie, valid for 14 days. The server keeps only their SHA-256 digests (in a 0600 file, so restarts don't log you out); a new password ends every session. |
| **Brute-force limits** | 5 failed logins per client address (an IPv6 /64 counts as one) per 15 minutes, 100 failures per hour from everyone together. Password checks run one at a time, so a flood of logins can't exhaust memory or CPU. Failures are logged with the client's address. |
| **Cross-site protection** | Every request that changes something must come from the app's own pages (`Sec-Fetch-Site` and `Origin` checks), so another website can't edit decks through your logged-in browser. |
| **Security headers** | A strict Content-Security-Policy (scripts, styles and API calls only from the site itself), no framing, HSTS, `nosniff`, `noindex`, and `no-store` caching for deck data. |
| **Startup refuses unsafe setups** | `--require-auth` stops the server if the password hash is missing. Without a hash, the server refuses any address but `127.0.0.1` unless you pass `--no-auth`. |
| **HTTPS reverse proxy** (Caddy or nginx) | The only way in. The app listens on `127.0.0.1:8787`, which the internet can't reach. |
| **systemd sandbox** (`deploy/deck-helper.service`) | The app runs as an unprivileged `deckhelper` user that can write only its decks, sessions and cache. The rest of the system is read-only; `/home`, `/root`, `/srv`, `/var/www`, `/var/backups`, `/etc/deck-helper` and other users' processes are invisible. There are no Linux capabilities, a system-call filter applies, the cloud metadata address is blocked, and memory is capped. |
| **Secrets file** | The API key and password hash are in `/etc/deck-helper/deck-helper.env`, readable only by root. systemd reads it before dropping privileges, so even the app's own user can't read the file. Nothing the app can write is read back as configuration, so code that once broke in can't plant settings (such as a different API address) that would capture a rotated key. The key is never sent to the browser: no API route returns it, and the in-app agent has no tool that reads files or the environment. |
| **Anthropic-side limits** | A dedicated workspace with a monthly spend limit and an expiring key, so a leaked key has bounded value (step 1). |

## 1. Protect the API key at Anthropic (do this first)

The goal is that a leaked key can't do much damage. In the [Claude Console](https://platform.claude.com):

1. **Create a workspace just for this app** (Settings → Workspaces → Create), for example `deck-helper`.
2. **Set a monthly spend limit on it**: [Spend limits](https://platform.claude.com/spending/spend-limits) → Workspace limits →
   choose `deck-helper` → Set limit. Pick an amount you're willing to lose, such as $20, and add an email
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

## 2. Prepare the server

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

## 3. Create the service user and folders

```bash
sudo useradd --system --home-dir /var/lib/deck-helper --shell /usr/sbin/nologin deckhelper
sudo install -d -o deckhelper -g deckhelper -m 0700 /var/lib/deck-helper /var/lib/deck-helper/decks
sudo install -d -o root -g root -m 0700 /etc/deck-helper
sudo install -d -o "$USER" -g "$USER" -m 0755 /opt/deck-helper
```

- `/opt/deck-helper` holds the code. It is owned by **you**, not by `deckhelper`, so a compromised app can't modify its own code.
- `/var/lib/deck-helper/decks` holds the decks. Only `deckhelper` can read it.
- `/etc/deck-helper` holds the secrets. Only root can read it.

## 4. Get the code and build it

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

## 5. Set the password and secrets

Generate a long random password and save it in your password manager. That is all you will ever type:

```bash
openssl rand -base64 24
```

Hash it. The command asks twice and doesn't echo what you type, and the password never reaches your shell history:

```bash
node /opt/deck-helper/apps/web/server/main.ts --hash-password
# prints something like scrypt:17:8:1:Zb3...:Qk9...
```

Create the secrets file, readable only by root, and edit it with `sudoedit` (so the key doesn't land in shell history either):

```bash
sudo install -o root -g root -m 0600 /dev/null /etc/deck-helper/deck-helper.env
sudoedit /etc/deck-helper/deck-helper.env
```

```ini
ANTHROPIC_API_KEY=sk-ant-...the key from step 1...
DECKHELPER_PASSWORD_HASH=scrypt:17:8:1:...the line printed above...
DECKHELPER_USER_AGENT=deck-helper/0.3 (personal deckbuilding tool)
# Optional:
# DECKHELPER_MODEL=claude-sonnet-5-5
# DECKHELPER_SESSION_DAYS=14
```

Check: `sudo ls -l /etc/deck-helper/` shows `-rw------- root root`.

## 6. Move your decks

**(laptop)** Stop the local web app (and anything else editing decks) so nothing changes mid-copy, then send the decks to
a staging folder in your server home:

```bash
dh paths                                                    # shows decks_dir; normally ~/.local/share/deck-helper/decks
rsync -a ~/.local/share/deck-helper/decks/ server:deck-import/
```

On the server, move them into place, owned by the service user, and remove the staging copy:

```bash
sudo rsync -a --chown=deckhelper:deckhelper --chmod=D0700,F0600 ~/deck-import/ /var/lib/deck-helper/decks/
rm -rf ~/deck-import
sudo ls /var/lib/deck-helper/decks | wc -l                  # same count as on the laptop (decks + covers/)
```

This copies everything: each deck's JSON includes its cards, notes, blocks and history; `covers/` holds uploaded cover
images. The cache (`~/.cache/deck-helper`) doesn't need to move.

**(laptop)** Once the site works (step 9), stop using the laptop copy so the two don't drift apart. Rename it and keep it as a
backup: `mv ~/.local/share/deck-helper/decks ~/.local/share/deck-helper/decks.moved-to-server`.

## 7. Run it as a service

```bash
sudo cp /opt/deck-helper/deploy/deck-helper.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now deck-helper
journalctl -u deck-helper -n 20 --no-pager
```

The log must say `login: required (client address from X-Forwarded-For)`. If it says
`--require-auth is set but DECKHELPER_PASSWORD_HASH is not`, fix the secrets file and run `sudo systemctl restart deck-helper`.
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

Then in a browser: open the site, log in, open a deck, make an edit, and log out with the button at the bottom of the
sidebar. After logging out, refreshing must show the login page again. After five wrong passwords, the next try must
say "Too many tries" (wait 15 minutes to try again).

## Everyday use

- **Logging in:** sessions last 14 days (`DECKHELPER_SESSION_DAYS`) and survive restarts and updates. To log out
  every browser at once: `sudo rm /var/lib/deck-helper/sessions.json && sudo systemctl restart deck-helper`.
- **Updating:** `cd /opt/deck-helper && ./deploy/update.sh` (fast-forwards to `main`, installs, builds, restarts).
- **Logs:** `journalctl -u deck-helper -f`. Failed logins show as `deck-helper: failed login from <address>`:
  `journalctl -u deck-helper | grep "failed login"`.
- **The `dh` CLI on the server:** run it as the service user so files keep the right owner:

  ```bash
  cd /opt/deck-helper && sudo -u deckhelper env DECKHELPER_DECKS_DIR=/var/lib/deck-helper/decks DECKHELPER_CACHE_DIR=/var/cache/deck-helper \
    DECKHELPER_CONFIG_DIR=/etc/deck-helper/no-config node /opt/deck-helper/packages/cli/src/main.ts deck list --brief
  ```

  The web app's Agent panel uses the same tools as the MCP server, so it covers most agent work. Connecting Claude Code
  on your laptop to the server's decks (MCP over SSH) would need a passwordless `sudo` rule. It is left out on purpose,
  to keep the server's attack surface small.

### Backups

The decks now exist only on the server. Back them up nightly with root's crontab (`sudo crontab -e`), keeping 30 days.
`umask 077` makes the archives readable by root only, so other users and apps on the server can't read your decks:

```cron
15 3 * * * umask 077; tar -czf /var/backups/deck-helper-$(date +\%F).tar.gz -C /var/lib/deck-helper decks && find /var/backups -name 'deck-helper-*.tar.gz' -mtime +30 -delete
```

Copy one off the server now and then. On the server, hand yourself a copy:
`sudo install -m 0600 -o "$USER" /var/backups/deck-helper-<date>.tar.gz ~/decks-backup.tar.gz`. Then **(laptop)**
`scp server:decks-backup.tar.gz . && ssh server rm decks-backup.tar.gz`.
To restore, stop the service, extract into `/var/lib/deck-helper`, `chown -R deckhelper:deckhelper` it, and start the service.

## If something goes wrong

- **You think the API key leaked:** in the Console, **Disable** the key on the API keys page, create a new one
  scoped to the `deck-helper` workspace, put it in `/etc/deck-helper/deck-helper.env` with `sudoedit`, and
  `sudo systemctl restart deck-helper`. Check the workspace's usage page for spending you don't recognize.
- **You think the password leaked:** pick a new one, run `--hash-password` again, replace `DECKHELPER_PASSWORD_HASH`, and
  restart. A new password hash ends every session, including any an attacker had.
- **"Too many tries" locks you out:** wait it out: at most 15 minutes for your address, up to an hour if someone is
  hammering the login from many addresses. Browsers that are already logged in keep working meanwhile, which is why
  sessions survive restarts. Restarting the service also clears the counters. If someone keeps it up, see the
  identity-aware proxies at the end of this guide.
- **Login works but every page bounces back to the login page:** the site isn't on HTTPS (the cookie is HTTPS-only), or
  the proxy doesn't pass the `Host` header.
- **Edits fail with "Cross-site request refused":** the proxy changes the `Host` header. Pass it through unchanged (step 8).

## What this does and doesn't protect against

It protects against people on the internet who find the site: they can't read or change your decks, can't reach the
agent, and can't get the API key, whose spending a leak would be capped by in any case. It also protects against
malicious websites you visit while logged in. If a bug in deck-helper were ever used to run code in it, the sandbox
keeps that code from modifying deck-helper's own code, writing anywhere but deck-helper's data, reading the secrets
file or home folders, seeing other processes, gaining privileges, or reaching the cloud metadata service.

The sandbox has limits you should know about:
- **Files:** the system is read-only to deck-helper but still *readable* where normal permissions allow. Keep your other
  apps' data folders closed to other users (mode `0700` or `0750`), or add them to `InaccessiblePaths=` in the unit.
- **Network:** deck-helper must reach the internet and accept connections on `127.0.0.1`, so it can also connect to
  other services on this machine. Make sure your databases and admin ports require a password, as they should anyway.

It can't protect against:
- **Someone who gets root on the server**, for example through another app running as root. Root can read any file and
  any process's memory, including the key. Run your other apps as their own unprivileged users too. The spend limit,
  key expiration and optional IP allowlist (step 1) cap the damage.
- **A compromised laptop or browser** (malware, a stolen password manager). Use a strong password manager password.
- **Someone who learns your password.** For a second factor, put an identity-aware proxy in front of the site, such as
  Cloudflare Access (with Cloudflare Tunnel, so the server needs no open ports at all) or Tailscale (private access only).
  The app's own login stays on behind either.
