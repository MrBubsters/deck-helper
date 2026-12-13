# Home server: deck-helper for every device on your home network

This guide runs deck-helper on one computer that stays on (a desktop, a mini PC, a home server) and lets you open
it from the phones, tablets and other computers on the same home network.

```mermaid
flowchart LR
  subgraph lan["Your home network"]
    phone["Phone"]
    laptop["Laptop"]
    tablet["Tablet"]
    server["The always-on computer<br/>deck-helper on port 8787<br/>decks stored here"]
  end
  phone --> server
  laptop --> server
  tablet --> server
  server --> net["Scryfall, EDHREC,<br/>Commander Spellbook"]
```

Do [GETTING-STARTED.md](GETTING-STARTED.md) on that computer first. This guide picks up from a deck-helper that
already works at `http://127.0.0.1:8787`.

**The server should be a Linux computer (or a Mac). On Windows with WSL, this guide does not work as written.**
WSL 2 normally sits behind its own private network inside Windows: the address `hostname -I` prints there cannot
be reached from other devices, and listening on `0.0.0.0` inside WSL does not open the port on the Windows
computer. To serve your home network from WSL you must first either switch WSL to mirrored networking or forward
port 8787 from Windows to WSL, and allow that port through the Windows firewall. Microsoft documents both in
[Accessing network applications with WSL](https://learn.microsoft.com/windows/wsl/networking). Other devices then
use the **Windows** computer's address (from `ipconfig` in Windows), not the one `hostname -I` prints in WSL.
The firewall in step 4 is then the Windows firewall, not `ufw`.

## Read this first: there is no login

In this setup deck-helper has **no accounts and no password**. Anyone who can reach the computer on port 8787 can
see, edit and delete every deck, and can use the agent and the photo reader on whatever Anthropic credentials the
server has, at your expense.

That is fine on a home network where you trust every device. It follows that:

- **Use it only on a network you trust.** Not on shared, office, dorm or guest Wi-Fi.
- **Never forward port 8787 on your router and never expose it to the internet.** For access away from home, use a
  private VPN (see [Away from home](#away-from-home)).
- **Everyone shares one set of decks.** There are no separate users.
- **Check whether the AI features are on before you open the port.** They can be on even if you never put
  `ANTHROPIC_API_KEY` in deck-helper's settings: the server uses any Anthropic credentials its process can find,
  which includes an `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` variable in the environment it is started from
  and a saved `ant auth login` profile of the user it runs as. With deck-helper running, ask it:

  ```bash
  curl -s http://127.0.0.1:8787/api/config
  ```

  `"agent":{"available":true, ...}` means everyone on the network can spend. (With a `"warning"` next to it, the
  server could not reach Anthropic to check: treat that as on.) `"available":false` means the AI features are off
  at this moment, and `"reason"` says why:

  - A reason starting "Could not resolve authentication method" means the server found no credentials at all.
    This is what a default install shows, and there is nothing to spend on.
  - "No valid Claude API credentials were found." means it found credentials and Anthropic rejected them. Nothing
    can be spent with them as they are.
  - Any other reason, such as "Model '...' was not found. Check DECKHELPER_MODEL.", means working credentials may
    well be there, and the features turn on once that cause is fixed.

  An "off" answer is checked again each time the server is asked, so it can turn into "on" without a restart. An
  "on" answer is remembered until the server restarts, even if the credentials are removed or revoked meanwhile.
  So after you change or remove credentials, restart deck-helper and then ask again.

  The answer belongs to the copy that is running: ask again after you set it up as a service in step 3, because a
  service's environment is not your terminal's.
- **If they are on, set a monthly spend limit** for those credentials in the
  [Claude Console](https://platform.claude.com), because everyone on the network can spend on them.

deck-helper enforces the first point as far as it can: it refuses to listen beyond the computer it runs on unless
you add `--no-auth`, which is you confirming the network is trusted.

## 1. Start it for the network

On the always-on computer, in the `deck-helper` folder:

```bash
npm run web -- --host 0.0.0.0 --no-auth --no-browser
```

- `--host 0.0.0.0` listens on every network interface instead of only `127.0.0.1`.
- `--no-auth` confirms you want that without a login.
- `--no-browser` stops it from opening a browser window on the server.

It prints:

```
deck-helper web: http://localhost:8787/
  accounts: off (local mode, decks in files)
```

Without `--no-auth` it stops with "--host 0.0.0.0 would let anyone on the network edit your decks without a
login", which is the safeguard described above.

## 2. Open it from another device

Find the server's address on your network:

```bash
hostname -I        # Linux: prints something like 192.168.1.50
```

(On macOS: `ipconfig getifaddr en0`.) On any device on the same network, open `http://192.168.1.50:8787` with your
server's address in place of `192.168.1.50`.

Home routers often hand out a different address after a restart. To keep the bookmark working, reserve the
address for the server in your router's settings (usually called a DHCP reservation or static lease).

### Opening it by name

deck-helper answers to IP addresses and to `localhost`, and refuses any other name with "This server doesn't
answer to that host name" (error 421). This blocks a kind of attack in which a malicious website points its own
name at a device on your network.

To use a name such as `mypc.local`, tell deck-helper the name is its own:

```bash
npm run web -- --host 0.0.0.0 --no-auth --no-browser --allowed-host mypc.local
```

`--allowed-host` can be given several times. The name itself has to resolve on your network already: `.local`
names work when the server announces itself with mDNS (Avahi on Linux, Bonjour on macOS), and many routers let
you assign a name to a device.

## 3. Keep it running

Started from a terminal, deck-helper stops when that terminal closes. On Linux, a systemd service starts it at
boot and restarts it if it fails.

Collect three values first:

```bash
whoami             # your user name
pwd                # run inside the deck-helper folder: the folder's full path
command -v node    # the full path of node
```

Create `/etc/systemd/system/deck-helper.service` (`sudo nano /etc/systemd/system/deck-helper.service`) with the
three values filled in:

```ini
[Unit]
Description=deck-helper web app (home network)
After=network-online.target
Wants=network-online.target

[Service]
User=YOUR_USER
WorkingDirectory=/home/YOUR_USER/deck-helper
ExecStart=/usr/bin/node apps/web/server/main.ts --host 0.0.0.0 --port 8787 --no-auth --no-browser
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

- `User=` is the user who installed deck-helper. The service runs as that user and reads `.env` in the
  `deck-helper` folder and `~/.config/deck-helper/.env`. It does **not** see variables you set in your own shell:
  see [Check what the service is using](#check-what-the-service-is-using) below.
- `WorkingDirectory=` is the `deck-helper` folder.
- `ExecStart=` must begin with the full path that `command -v node` printed. Append `--allowed-host <name>` here
  if you use one.

Stop any copy you started by hand, then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now deck-helper     # start now, and at every boot
systemctl status deck-helper                # "active (running)"
journalctl -u deck-helper -f                # follow the log; Ctrl+C to stop following
```

After changing the settings file, restart it: `sudo systemctl restart deck-helper`.

### Check what the service is using

A service does not inherit your terminal's environment. Anything you set with `export` in your shell or its
startup files (`DECKHELPER_DECKS_DIR`, `DECKHELPER_DATABASE_URL`, `ANTHROPIC_API_KEY`, the `XDG_*` folders) is
visible to `npm run web` and `./dh` in that terminal but not to the service. The service could then be keeping
its decks somewhere other than where `./dh` looks, and a backup made with `./dh` would be a backup of the wrong
decks. The same goes for the AI features: they can be on in one and off in the other. `XDG_CONFIG_HOME` matters
most of all, because it moves the settings file itself: with it set in your shell, `./dh` reads a settings file
the service never sees.

So keep every setting in a settings file that both read, and confirm it once the service is running:

```bash
curl -s http://127.0.0.1:8787/api/config     # what the running service uses
./dh paths                                   # what the command line uses, run from the deck-helper folder
```

`deck_store`, `database`, `owner` and `decks_dir` must be the same in both outputs, and `decks_dir` must be a
full path starting with `/`. A relative `DECKHELPER_DECKS_DIR` can print the same text in both and still be two
different folders, because each program resolves it from where it was started: replace it with the full path.

If the outputs differ, put the setting that differs into a settings file that **both** outputs list under
`env_files`, restart the service and compare again. `.env` in the `deck-helper` folder is always read by both;
keep it readable only by you (`chmod 600 .env`).

In the first output, also read `"agent":{"available": ...}` again: it tells you whether the service, as it now
runs, can spend on Anthropic credentials ([Read this first](#read-this-first-there-is-no-login)).

On macOS or Windows there is no systemd; keep a terminal open, or use the system's own way of starting a program at
login.

## 4. Limit who can reach it (recommended)

If the server runs a firewall, open port 8787 to your home network only. With `ufw` (Ubuntu, Debian), using your
own network's range in place of `192.168.1.0/24`:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 8787 proto tcp
sudo ufw status
```

The range is your server's address with the last number replaced by `0/24` on a typical home network
(`192.168.1.50` → `192.168.1.0/24`).

If devices can't connect and a firewall is on, this rule is usually what is missing.

## Things that work differently on the network

- **The "Copy decklist" button on the Publish tab does nothing on other devices.** Browsers allow a page to write
  to the clipboard only over HTTPS or on `localhost`, and this setup is plain HTTP. Tap the decklist text box
  below the button instead: it selects the whole list, ready to copy by hand. On the server itself, at
  `http://localhost:8787`, the button works.
- **Photos work from phones.** "Take photo" opens the phone's camera. Reading the photo needs the AI features to
  be on, on the server.
- **The AI features are shared, one at a time.** Without accounts the whole household counts as one user. The
  agent answers one message at a time across all devices: while it is working for one person, anyone else who
  sends a message gets "The agent is still working on the previous message." Photos are read one at a time too:
  a second person gets "A photo is already being read. Wait for it to finish." The server keeps ten agent chats;
  opening an eleventh drops the oldest idle one, and its owner has to start a new chat.
- **Two people editing the same deck: coordinate.** There is no locking and no merging. Each edit is applied on
  the server to the deck as it is at that moment, so adding or removing different cards from two devices works.
  An edit that replaces something whole does not: if two people have **Edit plan** open, the second to save
  replaces the first one's text without a warning, and the same goes for a block's purpose or the deck's name.
  The only collision deck-helper catches is two saves landing at the same instant, where the later one is refused
  with "This deck was just changed elsewhere, so the edit wasn't saved. It's reloaded now: try again." A page
  shows other people's changes after you switch back to its browser tab or make an edit yourself.
- **View settings are per device.** Card size, grouping, sorting and the pieces you tick in the Combos tab's game
  mode are remembered in each browser, not shared. A playtest game is not saved anywhere: closing the playtester
  ends it.

## The agent and the command line

Set `ANTHROPIC_API_KEY` in the settings file **on the server** (see
[Getting started](GETTING-STARTED.md#4-turn-on-the-ai-features-optional)) and restart the service. The agent can
then be used from every device, one message at a time for the whole household (see
[Things that work differently on the network](#things-that-work-differently-on-the-network)). The key stays on
the server; browsers never receive it.

The `./dh` command line and the MCP server work on the server as before, on the same decks. To use them from
another computer against the same decks, either connect to the server with SSH and run them there, or keep the
decks in a shared database ([DATABASE.md](DATABASE.md)).

## Updating

On the server, in the `deck-helper` folder:

```bash
git pull
npm install
npm run build
sudo systemctl restart deck-helper
```

## Backups

First make sure the command line sees the same decks as the service:
[Check what the service is using](#check-what-the-service-is-using). Then, on the server, in the `deck-helper`
folder, as the user the service runs as:

```bash
./dh store export ~/deck-backup-$(date +%F-%H%M%S)
```

This writes every deck and uploaded cover image into a new folder of deck files, named with the date and time.
Copy that folder off the server from time to time. It works wherever the decks are kept.

**Always export into a folder that doesn't exist yet**, as the command above does. A deck that is already in the
destination folder is skipped, not updated, and the command still reports success. Check the output: `skipped`
and `failed` must both be empty (`[]`).

**Back up while nobody is editing.** The export, like a copy of the folder, reads the decks one after another and
does not freeze them. A deck renamed, or a cover image replaced, while it runs can be missing from the backup
without any error. For a backup you can rely on, stop the service first and start it again afterwards:

```bash
sudo systemctl stop deck-helper
./dh store export ~/deck-backup-$(date +%F-%H%M%S)
sudo systemctl start deck-helper
```

Also pause anything else that edits the decks, such as an agent working through the command line or MCP server.

If `./dh paths` shows `"deck_store": "files"` (the default), the decks are also plain files in the folder it
prints as `decks_dir`, and copying that folder is an equally complete backup. If it shows `"postgres"`, the decks
are in the database and `decks_dir` is not where they live: use the command above or
[the database's own backups](DATABASE.md#backups-and-going-back-to-files).

## Away from home

Don't open the port to the internet. To reach your home deck-helper from elsewhere, put your devices and the
server on a private VPN such as [Tailscale](https://tailscale.com) or [WireGuard](https://www.wireguard.com), and
open the server by its VPN address (`http://100.x.y.z:8787` with Tailscale). If you open it by a VPN name instead
of the address, add that name with `--allowed-host`.

**A VPN is only as private as its member list.** deck-helper still has no login there, so every device that the
VPN lets reach this server can edit the decks and spend on its Anthropic credentials. Before you rely on it:

- Check who and what is on the VPN. A Tailscale network can include other people's accounts and devices shared
  into it; a WireGuard setup can have peers you have forgotten. Remove what you don't trust.
- If the VPN has access rules (Tailscale's access controls), allow port 8787 on this server only from your own
  devices.
- In the server's firewall, allow the trusted devices one by one, not the whole VPN. With `ufw`, one rule per
  device, using that device's VPN address in place of `100.64.0.2`:

  ```bash
  sudo ufw allow in on tailscale0 from 100.64.0.2 to any port 8787 proto tcp
  ```

  For WireGuard, use the name of your WireGuard interface (often `wg0`) in place of `tailscale0`.

The firewall rule from step 4 covers your home network's range only. If the page doesn't load over the VPN while
that firewall is on, a rule like the one above for that device is what is missing.

## Turning it off

To stop serving the network and remove what this guide set up:

```bash
sudo systemctl disable --now deck-helper              # stop the service and don't start it at boot
sudo rm /etc/systemd/system/deck-helper.service
sudo systemctl daemon-reload
```

Then remove the firewall rules you added. Repeat each `ufw allow ...` command you ran with `delete` in front of
`allow`, with your own network range:

```bash
sudo ufw delete allow from 192.168.1.0/24 to any port 8787 proto tcp
sudo ufw delete allow in on tailscale0 from 100.64.0.2 to any port 8787 proto tcp   # each VPN rule you added
sudo ufw status                                                        # no rule for port 8787 should be left
```

If you delete by number instead (`sudo ufw status numbered`, then `sudo ufw delete <number>`), look the numbers
up again after every deletion: `ufw` renumbers the remaining rules each time.

deck-helper itself, your decks and your settings are untouched: `npm run web` still runs it for this computer
only. To remove deck-helper completely, continue with
[Removing deck-helper](GETTING-STARTED.md#removing-deck-helper).

## Troubleshooting

| What you see | What to do |
|---|---|
| The page doesn't load from another device | Check the app is running with `--host 0.0.0.0` (the default answers only on the server itself), that both devices are on the same network, and the firewall rule in step 4. Guest Wi-Fi usually can't reach other devices. |
| "This server doesn't answer to that host name" | You opened it by a name. Use the IP address, or add the name with `--allowed-host` ([Opening it by name](#opening-it-by-name)). |
| It stops with `--host 0.0.0.0 would let anyone on the network edit your decks without a login` | Add `--no-auth`, after reading [Read this first](#read-this-first-there-is-no-login). |
| The service fails to start | `journalctl -u deck-helper -n 30` shows why. The usual cause is a wrong path in `ExecStart=` or `WorkingDirectory=`. |
| The page says "UI not built" | Run `npm run build` in the `deck-helper` folder, then `sudo systemctl restart deck-helper`. |
| `EADDRINUSE` in the log | Another copy is already using port 8787. Stop the one you started by hand. |
| The address stopped working after a router restart | The server was given a new address. Run `hostname -I` again and reserve the address in the router. |
| "Copy decklist" does nothing | See [Things that work differently on the network](#things-that-work-differently-on-the-network). |
