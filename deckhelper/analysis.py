"""Heuristic role tagging and deck health checks.

The role tags are regex heuristics on oracle text: good enough to count
"how much ramp do I have", not a replacement for the agent reading the card.
"""

from __future__ import annotations

import re
from collections import Counter

from . import scryfall
from .deck import Deck

ROLE_PATTERNS: dict[str, list[str]] = {
    "ramp": [
        r"add \{", r"add (one|two|three) mana", r"search your library for (a|up to \w+) .*land.* onto the battlefield",
        r"put (a|up to \w+) .*land cards? .*onto the battlefield", r"create (a|\w+) treasure",
        r"you may play an additional land",
    ],
    "draw": [r"draw (a|two|three|four|x|that many) cards?", r"draws? cards? equal", r"investigate",
             r"exile the top .* you may play", r"connive"],
    "removal": [r"destroy target", r"exile target (?!.*from (a|your) graveyard)", r"deals? .* damage to (any target|target creature|target planeswalker)",
                r"target (creature|permanent) gets -\d+/-\d+", r"return target (nonland )?(creature|permanent).* to its owner's hand",
                r"fights? target", r"target player sacrifices", r"each opponent sacrifices"],
    "counterspell": [r"counter target"],
    "wipe": [r"destroy all", r"exile all", r"all creatures get -", r"each creature deals? .*damage to itself",
             r"deals? \d+ damage to each creature", r"return all (nonland )?(creatures|permanents)"],
    "tutor": [r"search your library for (a|an|up to \w+) (?!basic)(?!.*\bland\b)"],
    "protection": [r"(gains?|have|has) (hexproof|indestructible|shroud|protection)", r"phases? out"],
    "recursion": [r"return .* from your graveyard to (your hand|the battlefield)", r"from your graveyard onto the battlefield"],
    "tokens": [r"create .* tokens?"],
    "sac_outlet": [r"sacrifice (a|another) (creature|permanent|artifact)\s*:"],
}
_COMPILED = {r: [re.compile(p, re.I) for p in ps] for r, ps in ROLE_PATTERNS.items()}

# Rough Commander targets for a typical 99. Agents should adjust to the deck's plan.
TARGETS = {"land": (35, 38), "ramp": (10, 12), "draw": (10, 12), "removal": (8, 12), "wipe": (2, 4)}


def roles(card: dict) -> list[str]:
    type_line = card.get("type_line") or ""
    text = card.get("oracle_text") or ""
    out = []
    if "Land" in type_line.split("//")[0]:
        out.append("land")
        # Lands that make mana are not "ramp" in the usual sense.
        text = ""
    for role, pats in _COMPILED.items():
        if any(p.search(text) for p in pats):
            out.append(role)
    return out


def primary_type(card: dict) -> str:
    tl = (card.get("type_line") or "").split("//")[0]
    for t in ("Land", "Creature", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment"):
        if t in tl:
            return t
    return "Other"


def analyze(deck: Deck) -> dict:
    names = list(deck.commanders) + list(deck.boards["mainboard"])
    cards, missing = scryfall.collection(names)
    commander_ci: set[str] = set()
    for c in deck.commanders:
        if c in cards:
            commander_ci.update(cards[c]["color_identity"])

    curve: Counter = Counter()
    types: Counter = Counter()
    role_counts: Counter = Counter()
    role_cards: dict[str, list[str]] = {}
    issues: list[str] = []
    total_usd = 0.0
    game_changers = []

    for name, qty in deck.boards["mainboard"].items():
        c = cards.get(name)
        if not c:
            continue
        pt = primary_type(c)
        types[pt] += qty
        if pt != "Land":
            curve[min(int(c.get("cmc") or 0), 7)] += qty
        for r in roles(c):
            role_counts[r] += qty
            role_cards.setdefault(r, []).append(name)
        total_usd += (c.get("usd") or 0) * qty
        if c.get("game_changer"):
            game_changers.append(name)
        if not c.get("commander_legal"):
            issues.append(f"Not Commander-legal: {name}")
        if deck.commanders and not set(c["color_identity"]) <= commander_ci:
            issues.append(f"Outside color identity {''.join(sorted(commander_ci))}: {name} ({''.join(c['color_identity'])})")
        if qty > 1 and "Basic Land" not in (c.get("type_line") or "") and "any number of cards named" not in c["oracle_text"]:
            issues.append(f"Singleton violation: {qty}x {name}")

    total = deck.count("mainboard")
    if deck.format == "commander" and total != 100:
        issues.append(f"Deck has {total} cards including commanders (needs 100)")
    if missing:
        issues.append(f"Unrecognized card names: {missing}")

    nonland = [cards[n] for n in deck.boards["mainboard"] if n in cards and primary_type(cards[n]) != "Land"]
    avg_cmc = round(sum((c.get("cmc") or 0) for c in nonland) / len(nonland), 2) if nonland else 0

    gaps = {}
    for role, (lo, hi) in TARGETS.items():
        have = types["Land"] if role == "land" else role_counts.get(role, 0)
        if have < lo:
            gaps[role] = f"{have} (want {lo}-{hi})"
        elif have > hi + 3:
            gaps[role] = f"{have} (high; typical {lo}-{hi})"

    return {
        "name": deck.name,
        "commanders": deck.commanders,
        "color_identity": "".join(c for c in "WUBRG" if c in commander_ci),
        "card_count": total,
        "avg_cmc_nonland": avg_cmc,
        "curve": dict(sorted(curve.items())),
        "types": dict(types.most_common()),
        "roles": dict(role_counts.most_common()),
        "role_gaps": gaps,
        "game_changers": game_changers,
        "est_price_usd": round(total_usd, 2),
        "issues": issues,
        "role_cards": role_cards,
    }
