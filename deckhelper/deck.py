"""Local deck model.

A deck is stored as decks/<slug>.json:

{
  "name": "Krenko Goblins",
  "format": "commander",
  "commanders": ["Krenko, Mob Boss"],
  "moxfield_id": "abc123" | null,
  "boards": {"mainboard": {"Sol Ring": 1, ...}, "maybeboard": {...}, "sideboard": {...}},
  "remote": {...boards as last pulled from Moxfield...} | null,
  "notes": "free text the agent/user keeps about the deck's plan",
  "blocks": [{"name": "Artifact recursion", "purpose": "...", "cards": [...], "suggested": false}],
  "history": [{"at": iso, "action": "add"|"remove"|..., "cards": [...], "board": ..., "reason": ...}]
}

`boards.mainboard` does NOT include the commanders.

Blocks are overlapping groups of cards that each achieve one goal feeding the deck's strategy
(like Moxfield tags / Archidekt categories). A card may be in any number of blocks. Blocks the
agent proposes carry `suggested: true` until the user accepts them.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path

from . import config

BOARDS = ("mainboard", "maybeboard", "sideboard")

_LINE = re.compile(
    r"^\s*(?:(?P<qty>\d+)\s*x?\s+)?(?P<name>.+?)"
    r"(?:\s+\((?P<set>[A-Za-z0-9]{2,6})\)(?:\s+(?P<num>[^\s*]+))?)?"
    r"(?:\s+\*[A-Za-z]+\*)*\s*$"
)
_SECTION = {
    "commander": "commanders", "commanders": "commanders",
    "deck": "mainboard", "main": "mainboard", "mainboard": "mainboard",
    "sideboard": "sideboard", "side": "sideboard",
    "maybeboard": "maybeboard", "maybe": "maybeboard", "considering": "maybeboard",
    "companion": "sideboard",
}


def now() -> str:
    return dt.datetime.now().isoformat(timespec="seconds")


def slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "deck"


@dataclass
class Deck:
    name: str
    commanders: list[str] = field(default_factory=list)
    format: str = "commander"
    moxfield_id: str | None = None
    boards: dict[str, dict[str, int]] = field(default_factory=lambda: {b: {} for b in BOARDS})
    remote: dict | None = None
    notes: str = ""
    history: list[dict] = field(default_factory=list)
    sources: dict[str, str] = field(default_factory=dict)  # {"moxfield": url, "archidekt": url, ...}
    blocks: list[dict] = field(default_factory=list)
    slug: str = ""

    def __post_init__(self) -> None:
        self.slug = self.slug or slugify(self.name)
        for b in BOARDS:
            self.boards.setdefault(b, {})
        if self.moxfield_id and "moxfield" not in self.sources:
            self.sources["moxfield"] = f"https://moxfield.com/decks/{self.moxfield_id}"

    # ---------- persistence ----------
    @property
    def path(self) -> Path:
        return config.DECKS_DIR / f"{self.slug}.json"

    def to_dict(self) -> dict:
        return {
            "schema": config.DECK_SCHEMA,
            "name": self.name,
            "format": self.format,
            "commanders": self.commanders,
            "moxfield_id": self.moxfield_id,
            "boards": {b: dict(sorted(self.boards[b].items())) for b in BOARDS},
            "remote": self.remote,
            "notes": self.notes,
            "sources": self.sources,
            "blocks": self.blocks,
            "history": self.history,
        }

    def save(self) -> Path:
        config.DECKS_DIR.mkdir(parents=True, exist_ok=True)
        # Atomic replace: a reader (or a concurrent save from the agent/UI) never sees a half-written file.
        tmp = self.path.with_name(f".{self.path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(self.to_dict(), indent=2, ensure_ascii=False) + "\n")
        os.replace(tmp, self.path)
        return self.path

    @classmethod
    def load(cls, ref: str) -> "Deck":
        p = Path(ref)
        if not p.suffix:
            p = config.DECKS_DIR / f"{slugify(ref)}.json"
            if not p.exists():
                # allow prefix / fuzzy match on slug
                matches = sorted(config.DECKS_DIR.glob(f"*{slugify(ref)}*.json"))
                if len(matches) == 1:
                    p = matches[0]
                elif len(matches) > 1:
                    raise FileNotFoundError(
                        f"'{ref}' is ambiguous: {', '.join(m.stem for m in matches)}"
                    )
        if not p.exists():
            raise FileNotFoundError(f"No deck '{ref}' in {config.DECKS_DIR}")
        d = json.loads(p.read_text())
        return cls(slug=p.stem, **{k: d.get(k) for k in (
            "name", "commanders", "format", "moxfield_id", "boards", "remote", "notes", "sources", "blocks", "history"
        ) if d.get(k) is not None})

    @staticmethod
    def list_all() -> list[dict]:
        out = []
        for p in sorted(config.DECKS_DIR.glob("*.json")):
            d = json.loads(p.read_text())
            out.append({
                "slug": p.stem,
                "name": d.get("name"),
                "commanders": d.get("commanders"),
                "cards": sum((d.get("boards") or {}).get("mainboard", {}).values()) + len(d.get("commanders") or []),
                "format": d.get("format", "commander"),
                "moxfield_id": d.get("moxfield_id"),
                "sources": d.get("sources") or {},
                "updated": (d.get("history") or [{}])[-1].get("at"),
            })
        return out

    # ---------- editing ----------
    def count(self, board: str = "mainboard") -> int:
        n = sum(self.boards[board].values())
        return n + (len(self.commanders) if board == "mainboard" else 0)

    def all_names(self) -> set[str]:
        names = set(self.commanders)
        for b in BOARDS:
            names.update(self.boards[b])
        return names

    def add(self, cards: list[str], board: str = "mainboard", qty: int = 1, reason: str = "") -> list[str]:
        added = []
        for c in cards:
            self.boards[board][c] = self.boards[board].get(c, 0) + qty
            added.append(c)
        if added:
            self.log("add", added, board, reason)
        return added

    def remove(self, cards: list[str], board: str = "mainboard", reason: str = "") -> tuple[list[str], list[str]]:
        removed, missing = [], []
        lower = {k.lower(): k for k in self.boards[board]}
        for c in cards:
            key = lower.get(c.lower())
            if key is None:
                missing.append(c)
                continue
            self.boards[board][key] -= 1
            if self.boards[board][key] <= 0:
                del self.boards[board][key]
            removed.append(key)
        if removed:
            self.log("remove", removed, board, reason)
        return removed, missing

    def move(self, cards: list[str], src: str, dst: str, reason: str = "") -> list[str]:
        moved, _ = self.remove(cards, src, reason="")
        if self.history and self.history[-1]["action"] == "remove":
            self.history.pop()
        for c in moved:
            self.boards[dst][c] = self.boards[dst].get(c, 0) + 1
        if moved:
            self.log("move", moved, f"{src}->{dst}", reason)
        return moved

    def log(self, action: str, cards: list[str], board: str, reason: str = "") -> None:
        self.history.append({"at": now(), "action": action, "cards": cards, "board": board, "reason": reason})

    # ---------- blocks ----------
    def block(self, name: str) -> dict | None:
        key = name.strip().lower()
        return next((b for b in self.blocks if b["name"].lower() == key), None)

    def upsert_block(self, name: str, purpose: str | None = None, cards: list[str] | None = None,
                     suggested: bool | None = None) -> dict:
        b = self.block(name)
        if b is None:
            b = {"name": name.strip(), "purpose": "", "cards": [], "suggested": False}
            self.blocks.append(b)
        if purpose is not None:
            b["purpose"] = purpose
        if cards is not None:
            b["cards"] = list(dict.fromkeys(cards))
        if suggested is not None:
            b["suggested"] = suggested
        return b

    def tag(self, card: str, block_names: list[str]) -> None:
        for n in block_names:
            b = self.upsert_block(n)
            if card not in b["cards"]:
                b["cards"].append(card)

    def blocks_of(self, card: str) -> list[str]:
        return [b["name"] for b in self.blocks if card in b["cards"]]

    # ---------- text formats ----------
    def to_text(self, include_maybe: bool = True, set_codes: bool = False, tags: bool = False) -> str:
        """Moxfield-compatible bulk-edit text. tags=True appends accepted blocks as ` #Tag` suffixes."""
        def t(n: str) -> str:
            if not tags:
                return ""
            names = [b["name"] for b in self.blocks if n in b["cards"] and not b.get("suggested")]
            return "".join(f" #{x}" for x in names)

        lines = ["Commander"] + [f"1 {c}{t(c)}" for c in self.commanders] + ["", "Deck"]
        lines += [f"{q} {n}{t(n)}" for n, q in sorted(self.boards["mainboard"].items())]
        if self.boards["sideboard"]:
            lines += ["", "Sideboard"] + [f"{q} {n}" for n, q in sorted(self.boards["sideboard"].items())]
        if include_maybe and self.boards["maybeboard"]:
            lines += ["", "Maybeboard"] + [f"{q} {n}" for n, q in sorted(self.boards["maybeboard"].items())]
        return "\n".join(lines) + "\n"

    @classmethod
    def from_text(cls, text: str, name: str, commanders: list[str] | None = None) -> "Deck":
        deck = cls(name=name)
        section = "mainboard"
        for raw in text.splitlines():
            line = raw.strip()
            if not line or line.startswith("//") or line.startswith("#"):
                continue
            header = line.rstrip(":").strip().lower()
            if header in _SECTION:
                section = _SECTION[header]
                continue
            line, tags = _split_tags(line)
            m = _LINE.match(line)
            if not m:
                continue
            qty = int(m.group("qty") or 1)
            card = m.group("name").strip()
            if tags and section in ("commanders", "mainboard"):
                deck.tag(card, tags)
            if section == "commanders":
                deck.commanders.append(card)
            else:
                deck.boards[section][card] = deck.boards[section].get(card, 0) + qty
        for c in commanders or []:
            deck.boards["mainboard"].pop(c, None)
            if c not in deck.commanders:
                deck.commanders.append(c)
        return deck


_ARCHIDEKT_SKIP = {"commander", "maybeboard", "sideboard", "considering"}


def _split_tags(line: str) -> tuple[str, list[str]]:
    """Pull tags off a decklist line.

    Moxfield:  `1 Sol Ring (C21) 263 #Ramp #!Mana Rocks`   (`#!` = global tag; card names never contain " #")
    Archidekt: `1x Sol Ring (c21) 263 [Ramp,Artifact{noDeck}]`  (optionally followed by ^Color Tag^)
    """
    tags: list[str] = []
    m = re.search(r"\s+\[([^\]]*)\](?:\s*\^[^^]*\^)?\s*$", line)
    if m:
        for raw in m.group(1).split(","):
            name = re.sub(r"\{[^}]*\}", "", raw).strip()
            if name and name.lower() not in _ARCHIDEKT_SKIP:
                tags.append(name)
        line = line[: m.start()]
    line = re.sub(r"(\s+\*[A-Za-z]+\*)+\s*$", "", line)  # foil/etched markers may trail the tags
    i = line.find(" #")
    if i >= 0:
        for raw in line[i + 2:].split(" #"):
            name = raw.lstrip("!").strip()
            if name:
                tags.append(name)
        line = line[:i]
    return line.rstrip(), list(dict.fromkeys(tags))


def diff_boards(old: dict[str, dict[str, int]], new: dict[str, dict[str, int]]) -> dict:
    """Card-level diff per board: {board: {"add": {name: n}, "remove": {name: n}}}."""
    out = {}
    for b in set(old) | set(new):
        o, n = old.get(b, {}), new.get(b, {})
        add = {c: n[c] - o.get(c, 0) for c in n if n[c] > o.get(c, 0)}
        rem = {c: o[c] - n.get(c, 0) for c in o if o[c] > n.get(c, 0)}
        if add or rem:
            out[b] = {"add": add, "remove": rem}
    return out


def boards_with_commanders(deck: Deck) -> dict[str, dict[str, int]]:
    b = {k: dict(v) for k, v in deck.boards.items()}
    b["commanders"] = {c: 1 for c in deck.commanders}
    return b
