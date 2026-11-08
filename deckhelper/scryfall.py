"""Scryfall client. Docs: https://scryfall.com/docs/api

All card results are reduced to a compact `summary` dict that is cheap for an
agent to read (no image URIs, no per-printing noise).
"""

from __future__ import annotations

from typing import Any, Iterable

from . import config
from .http import HttpError, cache, get_json, request_json

API = "https://api.scryfall.com"


def _oracle_text(card: dict) -> str:
    if card.get("oracle_text") is not None:
        return card["oracle_text"]
    faces = card.get("card_faces") or []
    return "\n//\n".join(f"{f.get('name')}: {f.get('oracle_text', '')}" for f in faces)


def _mana_cost(card: dict) -> str:
    if card.get("mana_cost") is not None and card.get("mana_cost") != "":
        return card["mana_cost"]
    faces = card.get("card_faces") or []
    return " // ".join(f.get("mana_cost", "") for f in faces if f.get("mana_cost"))


def _images(card: dict) -> dict:
    """Hotlinkable Scryfall image URLs. Multi-faced cards keep images per face."""
    uris = card.get("image_uris")
    faces = card.get("card_faces") or []
    if not uris and faces and faces[0].get("image_uris"):
        uris = faces[0]["image_uris"]
    out = {
        "small": (uris or {}).get("small"),
        "normal": (uris or {}).get("normal"),
        "art_crop": (uris or {}).get("art_crop"),
    }
    if len(faces) > 1 and faces[1].get("image_uris"):
        out["back"] = faces[1]["image_uris"].get("normal")
    return out


# Bump when the summary shape changes so stale cached summaries are not reused.
_CARD_KEY = "card2:"


def summarize(card: dict) -> dict:
    prices = card.get("prices") or {}
    return {
        "scryfall_id": card.get("id"),
        "images": _images(card),
        "name": card["name"],
        "mana_cost": _mana_cost(card),
        "cmc": card.get("cmc"),
        "type_line": card.get("type_line"),
        "oracle_text": _oracle_text(card),
        "power": card.get("power"),
        "toughness": card.get("toughness"),
        "colors": card.get("colors") or [],
        "color_identity": card.get("color_identity") or [],
        "keywords": card.get("keywords") or [],
        "commander_legal": (card.get("legalities") or {}).get("commander") == "legal",
        "game_changer": bool(card.get("game_changer")),
        "edhrec_rank": card.get("edhrec_rank"),
        "usd": _price(prices.get("usd")) or _price(prices.get("usd_foil")),
        "released_at": card.get("released_at"),
        "set": card.get("set"),
        "rarity": card.get("rarity"),
        "scryfall_uri": card.get("scryfall_uri"),
        "oracle_id": card.get("oracle_id"),
        "layout": card.get("layout"),
    }


def _price(v: Any) -> float | None:
    try:
        return float(v) if v is not None else None
    except ValueError:
        return None


def _remember(card: dict) -> None:
    s = summarize(card)
    names = {card["name"]}
    for face in card.get("card_faces") or []:
        if face.get("name"):
            names.add(face["name"])
    for n in names:
        cache().put(f"{_CARD_KEY}{n.lower()}", s)


def named(name: str, fuzzy: bool = False) -> dict:
    """Look up one card by name. Returns a summary."""
    hit = cache().get(f"{_CARD_KEY}{name.lower()}", config.TTL_SCRYFALL)
    if hit:
        return hit
    params = {"fuzzy" if fuzzy else "exact": name}
    card = get_json(f"{API}/cards/named", params=params, ttl=config.TTL_SCRYFALL)
    _remember(card)
    return summarize(card)


def collection(names: Iterable[str]) -> tuple[dict[str, dict], list[str]]:
    """Resolve many card names at once (75 per request).

    Returns ({requested_name: summary}, [not_found_names]).
    """
    names = list(dict.fromkeys(n for n in names if n))
    found: dict[str, dict] = {}
    todo: list[str] = []
    for n in names:
        hit = cache().get(f"{_CARD_KEY}{n.lower()}", config.TTL_SCRYFALL)
        if hit:
            found[n] = hit
        else:
            todo.append(n)

    missing: list[str] = []
    for i in range(0, len(todo), 75):
        chunk = todo[i : i + 75]
        resp = request_json(
            "POST",
            f"{API}/cards/collection",
            body={"identifiers": [{"name": n} for n in chunk]},
        )
        by_name: dict[str, dict] = {}
        for card in resp.get("data", []):
            _remember(card)
            by_name[card["name"].lower()] = card
            for face in card.get("card_faces") or []:
                by_name.setdefault(face.get("name", "").lower(), card)
        for n in chunk:
            card = by_name.get(n.lower())
            if card:
                found[n] = summarize(card)
            else:
                missing.append(n)
    # Second chance for typos / split-card spellings.
    still_missing = []
    for n in missing:
        try:
            found[n] = named(n, fuzzy=True)
        except HttpError:
            still_missing.append(n)
    return found, still_missing


def search(query: str, limit: int = 175, order: str = "edhrec", unique: str = "cards") -> list[dict]:
    """Full Scryfall search syntax (https://scryfall.com/docs/syntax).

    Default order is EDHREC rank so the most-played matches come first.
    """
    out: list[dict] = []
    url = f"{API}/cards/search"
    params: dict | None = {"q": query, "order": order, "unique": unique}
    while url and len(out) < limit:
        try:
            page = get_json(url, params=params, ttl=config.TTL_SCRYFALL)
        except HttpError as e:
            if e.status == 404:  # no results
                return out
            raise
        for card in page.get("data", []):
            _remember(card)
            out.append(summarize(card))
        url = page.get("next_page") if page.get("has_more") else None
        params = None  # next_page already has the query string
    return out[:limit]


def autocomplete(partial: str) -> list[str]:
    return get_json(f"{API}/cards/autocomplete", params={"q": partial}, ttl=config.TTL_SCRYFALL)["data"]
