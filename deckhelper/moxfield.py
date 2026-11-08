"""Moxfield integration.

Moxfield has no public API. Its site uses api2.moxfield.com, which sits behind
Cloudflare and rejects unknown clients. Moxfield *does* hand out approved
User-Agent strings to developers who ask (contact Moxfield support). Set it in
.env as MOXFIELD_USER_AGENT and the read calls below work. We do not spoof a
browser to get around their bot protection.

Without that, use the text path, which always works:
  - pull:  in Moxfield, Export -> "Copy for Moxfield" (or MTGO/plain text), then
           `deckhelper deck import <file> --name ... --moxfield-id <id>`
  - push:  `deckhelper mox push <deck>` prints the full bulk-edit text + diff;
           paste it into Moxfield's "Bulk Edit" for that deck.

Writes: Moxfield's write endpoints are private and require your login session,
so pushing is done through the bulk-edit text (by you, or by an agent driving
your logged-in browser). See CLAUDE.md.
"""

from __future__ import annotations

import re

from . import config
from .deck import Deck, diff_boards
from .http import HttpError, get_json

API = "https://api2.moxfield.com"
SITE = "https://moxfield.com"


class MoxfieldUnavailable(RuntimeError):
    pass


def public_id(ref: str) -> str:
    m = re.search(r"moxfield\.com/decks/([A-Za-z0-9_-]+)", ref)
    return m.group(1) if m else ref.strip()


def deck_url(pid: str) -> str:
    return f"{SITE}/decks/{pid}"


def _headers() -> dict:
    if not config.MOXFIELD_USER_AGENT:
        raise MoxfieldUnavailable(
            "Moxfield API access needs an approved User-Agent from Moxfield "
            "(set MOXFIELD_USER_AGENT in .env). Meanwhile, export the deck as text from "
            "Moxfield and run `deckhelper deck import`."
        )
    return {"User-Agent": config.MOXFIELD_USER_AGENT}


def _get(path: str, **params) -> dict:
    try:
        return get_json(f"{API}{path}", params=params or None, headers=_headers(), ttl=config.TTL_MOXFIELD)
    except HttpError as e:
        if e.status == 403:
            raise MoxfieldUnavailable(
                "Moxfield returned 403 (Cloudflare). Your MOXFIELD_USER_AGENT may be missing or not approved."
            ) from None
        raise


def user_decks(username: str | None = None) -> list[dict]:
    username = username or config.MOXFIELD_USERNAME
    if not username:
        raise ValueError("Pass a username or set MOXFIELD_USERNAME in .env")
    out, page = [], 1
    while True:
        resp = _get(f"/v2/users/{username}/decks", pageNumber=page, pageSize=100)
        for d in resp.get("data", []):
            out.append({
                "public_id": d.get("publicId"),
                "name": d.get("name"),
                "format": d.get("format"),
                "updated": d.get("lastUpdatedAtUtc"),
                "url": d.get("publicUrl") or deck_url(d.get("publicId", "")),
            })
        if page >= resp.get("totalPages", 1):
            return out
        page += 1


def _board_cards(board) -> dict[str, int]:
    """Handle both v2 ({name: {quantity, card}}) and v3 ({count, cards: {id: {quantity, card}}}) shapes."""
    if not board:
        return {}
    entries = board.get("cards", board) if isinstance(board, dict) else {}
    out: dict[str, int] = {}
    for e in entries.values():
        if not isinstance(e, dict) or "card" not in e:
            continue
        name = e["card"].get("name")
        out[name] = out.get(name, 0) + int(e.get("quantity", 1))
    return out


def fetch_deck(ref: str) -> dict:
    pid = public_id(ref)
    raw = _get(f"/v3/decks/all/{pid}")
    boards = raw.get("boards") or raw  # v3 nests under "boards"; v2 is top-level
    return {
        "public_id": pid,
        "name": raw.get("name"),
        "format": raw.get("format"),
        "commanders": list(_board_cards(boards.get("commanders"))),
        "boards": {
            "mainboard": _board_cards(boards.get("mainboard")),
            "sideboard": _board_cards(boards.get("sideboard")) | _board_cards(boards.get("companions")),
            "maybeboard": _board_cards(boards.get("maybeboard")),
        },
    }


def pull(ref: str, slug: str | None = None) -> Deck:
    """Fetch a Moxfield deck into the local store. Local edits are overwritten; remote snapshot is updated."""
    data = fetch_deck(ref)
    try:
        deck = Deck.load(slug) if slug else None
    except FileNotFoundError:
        deck = None
    if deck is None:
        deck = Deck(name=data["name"] or data["public_id"], slug=slug or "")
    deck.name = data["name"] or deck.name
    deck.format = data["format"] or deck.format
    deck.moxfield_id = data["public_id"]
    deck.commanders = data["commanders"]
    deck.boards = data["boards"]
    deck.remote = {"commanders": {c: 1 for c in data["commanders"]}, **data["boards"]}
    deck.log("pull", [], "all", f"pulled from {deck_url(data['public_id'])}")
    return deck


def push_plan(deck: Deck) -> dict:
    """What must change on Moxfield to match the local deck, plus the bulk-edit text."""
    local = {"commanders": {c: 1 for c in deck.commanders}, **deck.boards}
    changes = diff_boards(deck.remote, local) if deck.remote else None
    return {
        "moxfield_url": deck_url(deck.moxfield_id) if deck.moxfield_id else None,
        "changes_since_last_pull": changes,
        "bulk_edit_text": deck.to_text(),
        "instructions": (
            "Open the deck on Moxfield -> Bulk Edit -> replace everything with bulk_edit_text -> Save. "
            "Then run `deckhelper mox mark-synced <deck>` so future diffs are relative to this state."
        ),
    }


def mark_synced(deck: Deck) -> None:
    deck.remote = {"commanders": {c: 1 for c in deck.commanders}, **{b: dict(v) for b, v in deck.boards.items()}}
    deck.log("sync", [], "all", "marked as matching Moxfield")
