"""Candidate generation + scoring.

Pool sources (all optional, merged):
  - EDHREC commander page            ("commander")
  - EDHREC commander+theme pages     ("commander:<theme>")
  - EDHREC theme pages in the colors ("theme:<theme>")   -- for commander-less exploration
  - Scryfall searches                ("scryfall:<query>")

Every candidate is enriched with Scryfall data, filtered for legality and color
identity, and scored. The score is deliberately simple and explained in `why`
so the agent can overrule it.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field

from . import analysis, edhrec, scryfall
from .deck import Deck
from .http import HttpError

BASIC_LANDS = {"Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"}


@dataclass
class Request:
    commanders: list[str] = field(default_factory=list)
    colors: str | None = None  # needed only when there is no commander
    themes: list[str] = field(default_factory=list)
    queries: list[str] = field(default_factory=list)  # raw Scryfall queries (color filter added automatically)
    deck: Deck | None = None
    limit: int = 60
    max_usd: float | None = None
    no_game_changers: bool = False
    types: list[str] = field(default_factory=list)  # e.g. ["Creature", "Instant"]
    roles: list[str] = field(default_factory=list)  # e.g. ["ramp", "draw"]
    text: str | None = None  # regex that oracle text or type line must match
    new_only: bool = False  # only cards released recently / on EDHREC "new cards" lists
    since: str | None = None  # released_at >= YYYY-MM-DD
    include_lands: bool = True
    budget_page: str | None = None  # EDHREC "budget" / "expensive" variant


def _merge(pool: dict[str, dict], entry: dict, source: str) -> None:
    name = entry["name"]
    if not name or name in BASIC_LANDS:
        return
    p = pool.setdefault(name, {"name": name, "sources": [], "lists": set(), "synergy": None,
                               "inclusion": None, "trend_zscore": None, "num_decks": None})
    p["sources"].append(source)
    p["lists"].update(entry.get("lists") or ([entry["list"]] if entry.get("list") else []))
    for k in ("synergy", "inclusion", "trend_zscore", "num_decks"):
        v = entry.get(k)
        if v is not None and (p[k] is None or v > p[k]):
            p[k] = v


def build_pool(req: Request) -> tuple[dict[str, dict], list[str], dict]:
    pool: dict[str, dict] = {}
    warnings: list[str] = []
    meta: dict = {}
    if req.commanders:
        page = edhrec.commander(req.commanders, budget=req.budget_page)
        meta = {"edhrec_header": page["header"], "edhrec_decks": page["num_decks"], "edhrec_themes": page["themes"][:25]}
        if not req.colors and page.get("color_identity"):
            req.colors = "".join(page["color_identity"])
        for e in page["cards"].values():
            _merge(pool, e, "commander")
        for t in req.themes:
            try:
                tp = edhrec.commander(req.commanders, theme=t)
                for e in tp["cards"].values():
                    _merge(pool, e, f"commander:{t}")
            except HttpError as err:
                warnings.append(f"No EDHREC page for {req.commanders} + theme '{t}' ({err.status}); using theme page instead")
                _theme_into(pool, t, req.colors, warnings)
    else:
        for t in req.themes:
            _theme_into(pool, t, req.colors, warnings)

    ci = req.colors if req.colors is not None else ""
    for q in req.queries:
        full = f"({q}) legal:commander" + (f" id<={ci or 'C'}" if (req.commanders or req.colors is not None) else "")
        for c in scryfall.search(full, limit=150):
            _merge(pool, {"name": c["name"]}, f"scryfall:{q}")
    return pool, warnings, meta


def _theme_into(pool: dict, theme: str, colors: str | None, warnings: list[str]) -> None:
    try:
        tp = edhrec.theme(theme, colors or None)
    except HttpError as err:
        warnings.append(f"No EDHREC theme page for '{theme}' in {colors or 'all colors'} ({err.status}). "
                        "Try `deckhelper edhrec themes` for valid slugs.")
        return
    for tag, entries in tp["lists"].items():
        if tag in ("newcommanders", "topcommanders"):
            continue
        for e in entries:
            _merge(pool, e, f"theme:{theme}")


def score(c: dict) -> tuple[float, list[str]]:
    why: list[str] = []
    s = 0.0
    if c.get("synergy") is not None:
        s += 1.0 * c["synergy"]
        why.append(f"synergy {c['synergy']:+.2f}")
    if c.get("inclusion") is not None:
        s += 0.6 * c["inclusion"]
        why.append(f"in {c['inclusion']:.0%} of decks")
    theme_hits = len({x for x in c["sources"] if x.startswith(("commander:", "theme:"))})
    if theme_hits:
        s += 0.15 * theme_hits
        why.append(f"on {theme_hits} theme page(s)")
    if "newcards" in c["lists"] or (c.get("trend_zscore") or 0) > 1:
        tz = c.get("trend_zscore") or 0
        s += 0.1 + min(tz, 10) * 0.01
        why.append("hot/new on EDHREC" + (f" (trend z={tz:.1f})" if tz else ""))
    if any(x.startswith("scryfall:") for x in c["sources"]):
        s += 0.1
        why.append("matches search")
    if c.get("synergy") is None and c.get("inclusion") is None:
        rank = c.get("edhrec_rank") or 30000
        pop = max(0.0, 1 - math.log10(rank) / math.log10(30000))
        s += 0.3 * pop
        why.append(f"global EDHREC rank #{rank}")
    return round(s, 4), why


def recommend(req: Request) -> dict:
    if req.deck and not req.commanders:
        req.commanders = list(req.deck.commanders)
    pool, warnings, meta = build_pool(req)
    if not pool:
        return {"candidates": [], "warnings": warnings or ["Empty pool: give a commander, themes, or queries."], **meta}

    cards, missing = scryfall.collection(pool)
    in_deck = set(req.deck.commanders) | set(req.deck.boards["mainboard"]) if req.deck else set()
    maybe = set(req.deck.boards["maybeboard"]) if req.deck else set()
    ci = set(req.colors or "") if (req.commanders or req.colors is not None) else None
    text_re = re.compile(req.text, re.I) if req.text else None

    out = []
    for name, p in pool.items():
        c = cards.get(name)
        if not c or name in in_deck or c["name"] in in_deck:
            continue
        if not c["commander_legal"]:
            continue
        if ci is not None and not set(c["color_identity"]) <= ci:
            continue
        if req.max_usd is not None and (c.get("usd") or 0) > req.max_usd:
            continue
        if req.no_game_changers and c["game_changer"]:
            continue
        ptype = analysis.primary_type(c)
        if not req.include_lands and ptype == "Land":
            continue
        if req.types and not any(t.lower() in (c["type_line"] or "").lower() for t in req.types):
            continue
        r = analysis.roles(c)
        if req.roles and not set(req.roles) & set(r):
            continue
        if text_re and not (text_re.search(c["oracle_text"] or "") or text_re.search(c["type_line"] or "")):
            continue
        if req.since and (c.get("released_at") or "") < req.since:
            continue
        if req.new_only and "newcards" not in p["lists"] and not req.since:
            continue
        merged = {**p, **c, "lists": sorted(p["lists"])}
        sc, why = score(merged)
        out.append({
            "name": c["name"],
            "score": sc,
            "why": why,
            "in_maybeboard": name in maybe,
            "type": ptype,
            "type_line": c["type_line"],
            "mana_cost": c["mana_cost"],
            "cmc": c["cmc"],
            "roles": r,
            "synergy": p["synergy"],
            "inclusion": p["inclusion"],
            "trend_zscore": p["trend_zscore"],
            "usd": c["usd"],
            "game_changer": c["game_changer"],
            "released_at": c["released_at"],
            "oracle_text": c["oracle_text"],
            "images": c.get("images"),
            "scryfall_id": c.get("scryfall_id"),
            "sources": sorted(set(p["sources"])),
        })
    out.sort(key=lambda x: x["score"], reverse=True)
    if missing:
        warnings.append(f"Could not resolve on Scryfall: {missing[:10]}")
    return {**meta, "color_identity": req.colors, "pool_size": len(pool), "warnings": warnings,
            "candidates": out[: req.limit]}


def find_commanders(text: str | None = None, colors: str | None = None, theme: str | None = None, limit: int = 25) -> dict:
    """Find commanders for a mechanic/theme via EDHREC theme pages and Scryfall oracle search."""
    result: dict = {"edhrec": [], "scryfall": []}
    if theme:
        try:
            tp = edhrec.theme(theme, colors)
            for tag in ("topcommanders", "newcommanders"):
                for e in tp["lists"].get(tag, []):
                    result["edhrec"].append({"name": e["name"], "theme_decks": e["num_decks"], "list": tag})
        except HttpError as err:
            result["warning"] = f"No EDHREC theme page '{theme}' ({err.status})"
    if text or colors:
        q = "is:commander legal:commander"
        if text:
            q += f" ({text})"
        if colors:
            q += f" id<={colors}"
        for c in scryfall.search(q, limit=limit):
            result["scryfall"].append({k: c[k] for k in ("name", "mana_cost", "type_line", "color_identity",
                                                         "oracle_text", "edhrec_rank", "usd")})
    result["edhrec"] = result["edhrec"][:limit]
    return result
