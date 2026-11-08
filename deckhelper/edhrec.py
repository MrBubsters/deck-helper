"""EDHREC client (unofficial JSON at json.edhrec.com, the same data the site renders).

Key concepts in EDHREC card entries ("cardviews"):
  num_decks / potential_decks -> inclusion rate among decks that could play it
  synergy        -> how much more this commander plays it than the color identity at large (-1..1)
  lift           -> inclusion here / inclusion in general (>1 = over-represented)
  trend_zscore   -> how fast it is rising (present on "newcards"/trending entries)

List tags seen on commander pages: newcards, highsynergycards, topcards,
highliftcards, gamechangers, creatures, instants, sorceries, utilityartifacts,
enchantments, planeswalkers, utilitylands, manaartifacts, lands.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

from . import config
from .http import HttpError, get_json

BASE = "https://json.edhrec.com/pages"

COLOR_SLUGS = {
    "": "colorless", "C": "colorless",
    "W": "mono-white", "U": "mono-blue", "B": "mono-black", "R": "mono-red", "G": "mono-green",
    "WU": "azorius", "UB": "dimir", "BR": "rakdos", "RG": "gruul", "WG": "selesnya",
    "WB": "orzhov", "UR": "izzet", "BG": "golgari", "WR": "boros", "UG": "simic",
    "WUB": "esper", "UBR": "grixis", "BRG": "jund", "WRG": "naya", "WUG": "bant",
    "WBG": "abzan", "WUR": "jeskai", "UBG": "sultai", "WBR": "mardu", "URG": "temur",
    "UBRG": "glint-eye", "WBRG": "dune-brood", "WURG": "ink-treader",
    "WUBG": "witch-maw", "WUBR": "yore-tiller", "WUBRG": "five-color",
}


def color_key(colors: list[str] | str) -> str:
    return "".join(c for c in "WUBRG" if c in set(colors))


def slugify(name: str) -> str:
    # EDHREC uses the front face only for MDFCs/split commanders.
    name = name.split(" // ")[0]
    name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    name = name.lower().replace("'", "").replace(",", "")
    name = re.sub(r"[^a-z0-9]+", "-", name)
    return name.strip("-")


def commander_slug(commanders: list[str]) -> str:
    return "-".join(slugify(c) for c in commanders)


def _page(path: str) -> dict:
    return get_json(f"{BASE}/{path}.json", ttl=config.TTL_EDHREC)


def _cardlists(page: dict) -> dict[str, list[dict]]:
    lists = page.get("container", {}).get("json_dict", {}).get("cardlists", []) or []
    return {l.get("tag") or l.get("header", "").lower(): l.get("cardviews", []) for l in lists}


def _norm_card(cv: dict, list_tag: str) -> dict:
    nd, pd = cv.get("num_decks"), cv.get("potential_decks")
    return {
        "name": cv.get("name"),
        "list": list_tag,
        "synergy": cv.get("synergy"),
        "inclusion": round(nd / pd, 4) if nd and pd else None,
        "num_decks": nd,
        "potential_decks": pd,
        "lift": cv.get("lift"),
        "trend_zscore": cv.get("trend_zscore"),
    }


def commander(commanders: list[str] | str, theme: str | None = None, budget: str | None = None) -> dict:
    """Commander page, optionally narrowed by theme slug (e.g. 'tokens') or budget ('budget'/'expensive').

    Returns {"slug", "header", "num_decks", "themes": [...], "lists": {tag: [cards]}, "cards": {name: best entry}}.
    """
    if isinstance(commanders, str):
        commanders = [commanders]
    slug = commander_slug(commanders)
    path = f"commanders/{slug}"
    if theme:
        path += f"/{slugify(theme)}"
    if budget:
        path += f"/{budget}"
    try:
        page = _page(path)
    except HttpError as e:
        if e.status in (403, 404) and len(commanders) == 2:
            page = _page(path.replace(slug, commander_slug(commanders[::-1]), 1))
        else:
            raise
    return _digest(page, slug)


def theme(theme_slug: str, colors: str | list[str] | None = None) -> dict:
    """Theme ("tag") page, optionally restricted to a color identity (e.g. 'BR' or 'rakdos')."""
    path = f"tags/{slugify(theme_slug)}"
    if colors:
        ck = color_key(colors) if all(c in "WUBRGC" for c in colors) else None
        path += f"/{COLOR_SLUGS[ck] if ck is not None else colors}"
    return _digest(_page(path), theme_slug)


def list_themes(limit: int = 500) -> list[dict]:
    page = _page("tags")
    out = []
    for cvs in _cardlists(page).values():
        for cv in cvs:
            out.append({"theme": cv.get("name"), "slug": cv.get("url", "").split("/")[-1], "num_decks": cv.get("num_decks")})
    return out[:limit]


def average_deck(commanders: list[str] | str, budget: str | None = None) -> dict:
    """EDHREC's average decklist for a commander: {"commander": [...], "cards": {section: [[name, qty], ...]}}."""
    if isinstance(commanders, str):
        commanders = [commanders]
    path = f"average-decks/{commander_slug(commanders)}" + (f"/{budget}" if budget else "")
    deck = _page(path).get("deck", {})
    return {"commander": deck.get("commander"), "cards": deck.get("cards", {})}


def combos(commanders: list[str] | str, limit: int = 25) -> list[dict]:
    if isinstance(commanders, str):
        commanders = [commanders]
    page = _page(f"combos/{commander_slug(commanders)}")
    lists = page.get("container", {}).get("json_dict", {}).get("cardlists", []) or []
    out = []
    for l in lists[:limit]:
        c = l.get("combo", {})
        out.append({
            "cards": [cv.get("name") for cv in l.get("cardviews", [])],
            "results": c.get("results", []),
            "decks": c.get("count"),
            "percentage": c.get("percentage"),
        })
    return out


def _digest(page: dict, slug: str) -> dict:
    lists = {tag: [_norm_card(cv, tag) for cv in cvs] for tag, cvs in _cardlists(page).items()}
    cards: dict[str, dict] = {}
    for tag, entries in lists.items():
        for e in entries:
            if not e["name"]:
                continue
            prev = cards.get(e["name"])
            if prev is None:
                cards[e["name"]] = dict(e, lists=[tag])
            else:
                prev["lists"].append(tag)
                for k in ("synergy", "inclusion", "num_decks", "potential_decks", "lift", "trend_zscore"):
                    if prev.get(k) is None and e.get(k) is not None:
                        prev[k] = e[k]
    panels = page.get("panels") or {}
    themes = [
        {"theme": t.get("value"), "slug": t.get("slug"), "count": t.get("count")}
        for t in (panels.get("taglinks") or [])
    ]
    card = page.get("container", {}).get("json_dict", {}).get("card") or {}
    return {
        "slug": slug,
        "header": page.get("header"),
        "num_decks": card.get("num_decks"),
        "color_identity": card.get("color_identity"),
        "themes": themes,
        "lists": lists,
        "cards": cards,
    }


def summarize_page(d: dict[str, Any], per_list: int = 15) -> dict:
    """Small view for printing: list name -> top entries."""
    return {
        "header": d["header"],
        "num_decks": d["num_decks"],
        "themes": d["themes"][:20],
        "lists": {tag: entries[:per_list] for tag, entries in d["lists"].items()},
    }
