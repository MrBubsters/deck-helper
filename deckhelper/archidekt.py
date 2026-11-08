"""Archidekt import adapter (read-only).

Archidekt exposes the JSON its own site renders at
    GET https://archidekt.com/api/decks/<id>/
Staff describe it as open for reading but undocumented and unsupported, and ask
that anyone republishing pulled data link back to Archidekt. There is no
supported third-party write path, so we only import from it. Ask Archidekt for
permission before relying on this in a distributed product.

Mapping of Archidekt categories to our boards:
  category "Commander" (isPremier)         -> commanders
  categories with includedInDeck == False  -> maybeboard (Archidekt's "Maybeboard")
  category "Sideboard"                     -> sideboard
  everything else                          -> mainboard
"""

from __future__ import annotations

import re

from . import config
from .deck import Deck
from .http import get_json

API = "https://archidekt.com/api"
SITE = "https://archidekt.com"

# deckFormat ids seen on Archidekt; 3 = Commander/EDH.
FORMATS = {1: "standard", 2: "modern", 3: "commander", 4: "legacy", 5: "vintage", 6: "pauper",
           7: "custom", 8: "oathbreaker", 9: "pioneer", 10: "brawl", 11: "historic", 12: "pdh",
           13: "gladiator", 14: "premodern", 15: "alchemy", 16: "explorer", 17: "historic-brawl"}


def deck_id(ref: str) -> str:
    """Accept an Archidekt URL (.../decks/12345/slug) or a bare id."""
    m = re.search(r"archidekt\.com/(?:api/)?decks/(\d+)", ref)
    return m.group(1) if m else ref.strip().rstrip("/")


def deck_url(did: str) -> str:
    return f"{SITE}/decks/{did}"


def fetch_deck(ref: str) -> dict:
    did = deck_id(ref)
    raw = get_json(f"{API}/decks/{did}/", ttl=config.TTL_ARCHIDEKT)
    cats = {c["name"]: c for c in raw.get("categories") or []}
    commanders: list[str] = []
    boards: dict[str, dict[str, int]] = {"mainboard": {}, "sideboard": {}, "maybeboard": {}}
    tags: dict[str, list[str]] = {}  # category -> cards (deck cards only)
    for entry in raw.get("cards") or []:
        card = (entry.get("card") or {}).get("oracleCard") or {}
        name = card.get("name")
        if not name:
            continue
        qty = int(entry.get("quantity") or 1)
        names = entry.get("categories") or []
        target = "mainboard"
        in_deck = all(cats.get(n, {}).get("includedInDeck", True) for n in names)
        if in_deck:
            for n in names:
                if n not in ("Commander", "Sideboard"):
                    tags.setdefault(n, []).append(name)
        if "Commander" in names:
            if name not in commanders:
                commanders.append(name)
            continue
        if any(not cats.get(n, {}).get("includedInDeck", True) for n in names):
            target = "maybeboard"
        elif "Sideboard" in names:
            target = "sideboard"
        boards[target][name] = boards[target].get(name, 0) + qty
    return {
        "id": did,
        "name": raw.get("name"),
        "format": FORMATS.get(raw.get("deckFormat"), "commander"),
        "owner": (raw.get("owner") or {}).get("username"),
        "updated": raw.get("updatedAt"),
        "url": deck_url(did),
        "commanders": commanders,
        "boards": boards,
        "tags": tags,
    }


def pull(ref: str, slug: str | None = None, name: str | None = None) -> Deck:
    """Import an Archidekt deck into the local store (creates or overwrites the local deck)."""
    data = fetch_deck(ref)
    deck = Deck(name=name or data["name"] or f"archidekt-{data['id']}", slug=slug or "",
                commanders=data["commanders"], format=data["format"], boards=data["boards"])
    deck.sources = {"archidekt": data["url"]}
    deck.blocks = [{"name": n, "purpose": "", "cards": cs, "suggested": False} for n, cs in data["tags"].items()]
    deck.remote = {"commanders": {c: 1 for c in deck.commanders}, **{b: dict(v) for b, v in deck.boards.items()}}
    deck.log("import", [], "all", f"imported from {data['url']}")
    return deck
