"""Commander Spellbook client: combos in a decklist and a bracket estimate.

Commander Spellbook (https://commanderspellbook.com, run with EDHREC) has an open JSON API:
  POST /find-my-combos     {"commanders": [{"card": name}], "main": [{"card": name, "quantity": n}]}
  POST /estimate-bracket   same body
No key is needed. Responses are cached for a day. Show "Combo data from Commander Spellbook" with a link
wherever combo data is displayed.
"""

from __future__ import annotations

from . import config
from .http import request_json

API = "https://backend.commanderspellbook.com"
SITE = "https://commanderspellbook.com"

BRACKET_TAGS = {
    "E": "Exhibition", "C": "Core", "O": "Oddball", "P": "Powerful", "S": "Spicy", "R": "Ruthless", "B": "Banned",
}
ZONES = {"B": "battlefield", "H": "hand", "G": "graveyard", "E": "exile", "L": "library", "C": "command zone"}
# Results that end the game or take it over: worth flagging when judging a deck's power.
_WIN_WORDS = ("win the game", "loses the game", "infinite damage", "infinite lifeloss", "infinite life loss",
              "infinite mill", "infinite combat", "infinite turns")


def _body(commanders: list[str], main: dict[str, int]) -> dict:
    return {"commanders": [{"card": c} for c in commanders],
            "main": [{"card": n, "quantity": int(q)} for n, q in sorted(main.items())]}


def _post(path: str, body: dict) -> dict:
    return request_json("POST", f"{API}{path}", body=body, ttl=config.TTL_SPELLBOOK)


def combo_url(variant_id: str) -> str:
    return f"{SITE}/combo/{variant_id}/"


def _norm(v: dict, have: set[str]) -> dict:
    cards = []
    for u in v.get("uses") or []:
        c = u.get("card") or {}
        cards.append({
            "name": c.get("name"),
            "image": c.get("imageUriFrontNormal") or c.get("imageUriFrontSmall"),
            "zones": [ZONES.get(z, z) for z in u.get("zoneLocations") or []],
            "must_be_commander": bool(u.get("mustBeCommander")),
            "state": next((u.get(k) for k in ("battlefieldCardState", "exileCardState", "graveyardCardState",
                                              "libraryCardState") if u.get(k)), ""),
            "in_deck": c.get("name") in have,
        })
    produces = [p.get("feature", {}).get("name") for p in v.get("produces") or [] if p.get("feature")]
    text = " ".join(produces).lower()
    return {
        "id": v.get("id"),
        "url": combo_url(v.get("id", "")),
        "cards": cards,
        "missing": [c["name"] for c in cards if not c["in_deck"]],
        "requires": [r.get("template", {}).get("name") for r in v.get("requires") or [] if r.get("template")],
        "produces": produces,
        "wins": any(w in text for w in _WIN_WORDS),
        "infinite": "infinite" in text,
        "prerequisites": [x for x in (v.get("easyPrerequisites"), v.get("notablePrerequisites")) if x],
        "steps": [s for s in (v.get("description") or "").split("\n") if s.strip()],
        "mana_needed": v.get("manaNeeded") or "",
        "mana_value_needed": v.get("manaValueNeeded"),
        "identity": v.get("identity"),
        "popularity": v.get("popularity") or 0,
        "bracket_tag": v.get("bracketTag"),
        "bracket": BRACKET_TAGS.get(v.get("bracketTag") or "", v.get("bracketTag")),
    }


def find_combos(commanders: list[str], main: dict[str, int]) -> dict:
    """Raw-ish Find My Combos result, normalized. `main` excludes commanders."""
    have = set(commanders) | set(main)
    res = _post("/find-my-combos?limit=1000", _body(commanders, main)).get("results") or {}
    return {
        "identity": res.get("identity"),
        "included": [_norm(v, have) for v in res.get("included") or []],
        "almost": [_norm(v, have) for v in res.get("almostIncluded") or []],
        "almost_other_colors": len(res.get("almostIncludedByAddingColors") or []),
    }


def estimate_bracket(commanders: list[str], main: dict[str, int]) -> dict:
    """Spellbook's bracket estimate for the deck plus per-combo power flags keyed by combo id."""
    r = _post("/estimate-bracket", _body(commanders, main))
    flags = {}
    for c in r.get("combos") or []:
        cid = (c.get("combo") or {}).get("id")
        if not cid:
            continue
        flags[cid] = {
            "two_card": bool(c.get("definitelyTwoCard")),
            "arguably_two_card": bool(c.get("arguablyTwoCard")),
            "speed": c.get("speed"),
            "lock": bool(c.get("lock")),
            "extra_turns": bool(c.get("extraTurn")),
            "mass_land_denial": bool(c.get("massLandDenial")),
            "skip_turns": bool(c.get("skipTurns")),
            "controls_opponents": bool(c.get("controlAllOpponents") or c.get("controlSomeOpponents")),
            "relevant": bool(c.get("relevant")),
        }
    cards = r.get("cards") or []
    return {
        "tag": r.get("bracketTag"),
        "label": BRACKET_TAGS.get(r.get("bracketTag") or "", r.get("bracketTag")),
        "combo_flags": flags,
        "game_changers": [(c.get("card") or {}).get("name") for c in cards if c.get("gameChanger")],
        "mass_land_denial": [(c.get("card") or {}).get("name") for c in cards if c.get("massLandDenial")],
        "extra_turns": [(c.get("card") or {}).get("name") for c in cards if c.get("extraTurn")],
        "banned": [(c.get("card") or {}).get("name") for c in cards if c.get("banned")],
    }
