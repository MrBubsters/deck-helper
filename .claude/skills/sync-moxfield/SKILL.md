---
name: sync-moxfield
description: Pull the user's decks from Moxfield into the local store, or push local changes back to Moxfield. Use when the user mentions Moxfield, importing or syncing their decks, or updating a deck online.
---

# Moxfield sync

Never bypass Moxfield's bot protection. Don't spoof browser user agents or replay cookies.

## Pull
- Archidekt links import directly: `./dh deck import-url <url>`.
- If `MOXFIELD_USER_AGENT` is set in `.env`, run `./dh mox decks [username]`, then `./dh mox pull <url>` or `./dh mox pull-all`.
- Otherwise, or on a "Moxfield unavailable" error, ask the user to export the deck as text from Moxfield
  (Export -> Copy as plain text) and paste it. Then run:
  `./dh deck import - --name "<deck name>" --moxfield-id <deck url>`, with the text on stdin via a heredoc.
- Pulling overwrites local edits. Run `./dh deck diff <d>` first and warn the user if there are unpushed changes.

## Push
1. `./dh mox push <d>` returns the changes since the last pull and the full bulk-edit text.
2. Show the user the diff in plain words (adds and cuts).
3. The user pastes `bulk_edit_text` into Moxfield -> the deck -> Bulk Edit -> Save.
   `./dh mox push <d> --text-only` prints only the text. If the user asks and a browser tool is connected,
   you may do this in their logged-in browser. Confirm before saving.
4. After it is saved, run `./dh mox mark-synced <d>`.
