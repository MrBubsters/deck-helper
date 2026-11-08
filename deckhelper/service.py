"""One layer of plain-Python operations shared by the CLI, the MCP server and the web API.

Every function takes simple arguments and returns JSON-serializable dicts/lists.
This is the product's API surface; the three front ends are thin wrappers over it.
"""

from __future__ import annotations

from . import analysis, archidekt, edhrec, moxfield, recommend, scryfall, spellbook
from .http import HttpError
from .deck import BOARDS, Deck, boards_with_commanders, diff_boards, slugify


class NotFound(LookupError):
    pass


class BadRequest(ValueError):
    pass


def _load(ref: str) -> Deck:
    try:
        return Deck.load(ref)
    except FileNotFoundError as e:
        raise NotFound(str(e)) from None


def _names(items: list[str] | str) -> list[str]:
    """Accept ["A", "B"] or "A; B" or a newline list."""
    if isinstance(items, str):
        items = [items]
    out: list[str] = []
    for n in items:
        out += [x.strip() for x in n.replace("\n", ";").split(";") if x.strip()]
    return out


def _check_board(board: str) -> str:
    if board not in BOARDS:
        raise BadRequest(f"board must be one of {BOARDS}")
    return board


# ---------------- cards ----------------

def card(name: str, fuzzy: bool = False) -> dict:
    return scryfall.named(name, fuzzy=fuzzy)


def cards(names: list[str] | str) -> dict:
    found, missing = scryfall.collection(_names(names))
    return {"cards": list(found.values()), "not_found": missing}


def search(query: str, limit: int = 50, order: str = "edhrec") -> list[dict]:
    return scryfall.search(query, limit=limit, order=order)


def autocomplete(partial: str) -> list[str]:
    return scryfall.autocomplete(partial)


# ---------------- decks ----------------

def list_decks() -> list[dict]:
    """All decks, with commander art + color identity for the deck picker (from the card cache)."""
    decks = Deck.list_all()
    names = {c for d in decks for c in d.get("commanders") or []}
    try:
        found, _ = scryfall.collection(names) if names else ({}, [])
    except Exception:  # noqa: BLE001 - offline: the list still works without art
        found = {}
    for d in decks:
        cards = [found.get(c) for c in d.get("commanders") or []]
        d["commander_art"] = next(((c.get("images") or {}).get("art_crop") for c in cards if c), None)
        ci = {x for c in cards if c for x in c.get("color_identity") or []}
        d["color_identity"] = "".join(x for x in "WUBRG" if x in ci)
    return decks


def get_deck(ref: str, with_cards: bool = False, history: int = 10) -> dict:
    d = _load(ref)
    out = d.to_dict()
    out["slug"] = d.slug
    out["card_count"] = d.count()
    out.pop("remote", None)
    out["history"] = out["history"][-history:] if history else []
    if with_cards:
        found, missing = scryfall.collection(d.all_names())
        out["cards"] = found  # keyed by the name as it appears in the boards
        out["not_found"] = missing
    return out


def deck_text(ref: str, include_maybe: bool = True, tags: bool = False) -> str:
    return _load(ref).to_text(include_maybe=include_maybe, tags=tags)


def create_deck(name: str, commanders: list[str] | str | None = None, notes: str = "",
                from_average: bool = False, slug: str | None = None, force: bool = False) -> dict:
    d = Deck(name=name, commanders=_names(commanders or []), slug=slug or "")
    if d.path.exists() and not force:
        raise BadRequest(f"Deck '{d.slug}' exists (pass force=True to overwrite)")
    if d.commanders:
        found, missing = scryfall.collection(d.commanders)
        if missing:
            raise BadRequest(f"Unknown commander name(s): {missing}")
        d.commanders = [found[c]["name"] for c in d.commanders]
    if from_average:
        if not d.commanders:
            raise BadRequest("from_average needs a commander")
        avg = edhrec.average_deck(d.commanders)
        for _section, entries in avg["cards"].items():
            for cname, qty in entries:
                if cname not in d.commanders:
                    d.boards["mainboard"][cname] = d.boards["mainboard"].get(cname, 0) + qty
        d.log("seed", [], "mainboard", "seeded from EDHREC average deck")
    d.notes = notes or ""
    d.log("create", [], "all", notes or "")
    d.save()
    return {"slug": d.slug, "path": str(d.path), "commanders": d.commanders, "cards": d.count()}


def import_text(text: str, name: str, commanders: list[str] | str | None = None, slug: str | None = None,
                source_url: str | None = None, force: bool = False) -> dict:
    d = Deck.from_text(text, name, commanders=_names(commanders or []))
    if slug:
        d.slug = slug
    if d.path.exists() and not force:
        raise BadRequest(f"Deck '{d.slug}' exists (pass force=True to overwrite)")
    if source_url and "moxfield.com" in source_url:
        d.moxfield_id = moxfield.public_id(source_url)
        d.sources["moxfield"] = moxfield.deck_url(d.moxfield_id)
        moxfield.mark_synced(d)
    elif source_url:
        d.sources["url"] = source_url
    d.log("import", [], "all", f"imported from {source_url or 'text'}")
    d.save()
    return {"slug": d.slug, "commanders": d.commanders, "cards": d.count()}


def import_url(url: str, name: str | None = None, slug: str | None = None, force: bool = False) -> dict:
    """Import from a deck host by URL. Archidekt works (public JSON); Moxfield needs text or an approved UA."""
    if "archidekt.com" in url:
        d = archidekt.pull(url, slug=slug, name=name)
    elif "moxfield.com" in url:
        try:
            d = moxfield.pull(url, slug=slug)
        except moxfield.MoxfieldUnavailable as e:
            raise BadRequest(
                f"{e} Export the deck from Moxfield as text and use import_text with source_url={url}."
            ) from None
        if name:
            d.name = name
    else:
        raise BadRequest("Only archidekt.com and moxfield.com URLs are supported; paste text for other sites.")
    if d.path.exists() and not force:
        raise BadRequest(f"Deck '{d.slug}' exists (pass force=True to overwrite)")
    d.save()
    return {"slug": d.slug, "name": d.name, "commanders": d.commanders, "cards": d.count(), "sources": d.sources}


def delete_deck(ref: str) -> dict:
    d = _load(ref)
    d.path.unlink()
    return {"deleted": d.slug}


def rename_deck(ref: str, name: str) -> dict:
    d = _load(ref)
    d.name = name
    d.log("rename", [], "all", name)
    d.save()
    return {"slug": d.slug, "name": d.name}


def add_cards(ref: str, names: list[str] | str, board: str = "mainboard", reason: str = "") -> dict:
    d = _load(ref)
    _check_board(board)
    wanted = _names(names)
    found, missing = scryfall.collection(wanted)
    canonical = [found[n]["name"] for n in wanted if n in found]
    if canonical:
        d.add(canonical, board, reason=reason)
        d.save()
    return {"added": canonical, "not_found": missing, "board": board, "count": d.count()}


def remove_cards(ref: str, names: list[str] | str, board: str = "mainboard", reason: str = "") -> dict:
    d = _load(ref)
    _check_board(board)
    removed, missing = d.remove(_names(names), board, reason=reason)
    if removed:
        d.save()
    return {"removed": removed, "not_in_board": missing, "board": board, "count": d.count()}


def move_cards(ref: str, names: list[str] | str, src: str = "maybeboard", dst: str = "mainboard",
               reason: str = "") -> dict:
    d = _load(ref)
    _check_board(src)
    _check_board(dst)
    moved = d.move(_names(names), src, dst, reason=reason)
    if moved:
        d.save()
    return {"moved": moved, "from": src, "to": dst, "count": d.count()}


def set_quantity(ref: str, name: str, qty: int, board: str = "mainboard", reason: str = "") -> dict:
    """Set an exact count (0 removes). Used by the web editor's +/- buttons."""
    d = _load(ref)
    _check_board(board)
    if qty < 0:
        raise BadRequest("qty must be >= 0")
    lower = {k.lower(): k for k in d.boards[board]}
    key = lower.get(name.lower())
    if key is None:
        found, missing = scryfall.collection([name])
        if missing:
            return {"not_found": missing, "count": d.count()}
        key = found[name]["name"]
    have = d.boards[board].get(key, 0)
    if qty > have:
        d.add([key], board, qty=qty - have, reason=reason)
    elif qty < have:
        for _ in range(have - qty):
            d.boards[board][key] -= 1
        if d.boards[board][key] <= 0:
            del d.boards[board][key]
        d.log("remove", [key] * (have - qty), board, reason)
    if qty != have:
        d.save()
    return {"name": key, "board": board, "qty": qty, "count": d.count()}


def set_commanders(ref: str, commanders: list[str] | str) -> dict:
    d = _load(ref)
    wanted = _names(commanders)
    found, missing = scryfall.collection(wanted)
    if missing:
        raise BadRequest(f"Unknown card name(s): {missing}")
    new = [found[c]["name"] for c in wanted]
    if len(new) > 2:
        raise BadRequest("A deck has at most two commanders (partners / background).")
    # Former commanders return to the mainboard instead of disappearing.
    for c in d.commanders:
        if c not in new:
            d.boards["mainboard"][c] = d.boards["mainboard"].get(c, 0) + 1
    # New commanders leave the 99 (one copy).
    for c in new:
        if c in d.boards["mainboard"]:
            d.boards["mainboard"][c] -= 1
            if d.boards["mainboard"][c] <= 0:
                del d.boards["mainboard"][c]
    d.commanders = new
    d.log("set-commander", d.commanders, "commanders", "")
    d.save()
    return {"commanders": d.commanders, "count": d.count()}


def set_notes(ref: str, text: str, append: bool = False) -> dict:
    d = _load(ref)
    d.notes = (d.notes + "\n" if d.notes and append else "") + text
    d.save()
    return {"notes": d.notes}


# ---------------- blocks (overlapping card groups that each serve one goal) ----------------

def _in_deck(d: Deck) -> list[str]:
    return list(d.commanders) + [n for n in d.boards["mainboard"]]


def get_blocks(ref: str) -> dict:
    """Blocks with their live members (cards no longer in the deck are hidden), plus untagged cards."""
    d = _load(ref)
    present = _in_deck(d)
    have = set(present)
    blocks = []
    for b in d.blocks:
        cards = [c for c in b["cards"] if c in have]
        blocks.append({**b, "cards": cards, "count": len(cards)})
    tagged = {c for b in blocks for c in b["cards"]}
    return {
        "blocks": blocks,
        "untagged": [c for c in present if c not in tagged],
        "card_blocks": {c: d.blocks_of(c) for c in present if d.blocks_of(c)},
    }


def _resolve_members(d: Deck, cards: list[str]) -> tuple[list[str], list[str]]:
    lower = {c.lower(): c for c in _in_deck(d)}
    ok, missing = [], []
    for c in _names(cards):
        k = lower.get(c.lower())
        (ok if k else missing).append(k or c)
    return ok, missing


def set_blocks(ref: str, blocks: list[dict], suggested: bool = True, replace_suggested: bool = True) -> dict:
    """Write a set of blocks at once: [{"name", "purpose", "cards": [...]}].

    suggested=True (the default for agents) marks them as suggestions the user accepts or dismisses.
    replace_suggested=True first drops earlier suggestions. Accepted blocks are never overwritten here:
    a name that matches an accepted block is reported in `conflicts` (use edit_block for those).
    """
    d = _load(ref)
    if replace_suggested:
        d.blocks = [b for b in d.blocks if not b.get("suggested")]
    written, conflicts, not_in_deck = [], [], {}
    for spec in blocks:
        name = (spec.get("name") or "").strip()
        if not name:
            continue
        existing = d.block(name)
        if existing and not existing.get("suggested"):
            conflicts.append(name)
            continue
        cards, missing = _resolve_members(d, spec.get("cards") or [])
        if missing:
            not_in_deck[name] = missing
        d.upsert_block(name, purpose=spec.get("purpose", ""), cards=cards, suggested=suggested)
        written.append(name)
    d.log("blocks", written, "blocks", ("suggested " if suggested else "set ") + f"{len(written)} block(s)")
    d.save()
    out = get_blocks(ref)
    return {"written": written, "conflicts": conflicts, "not_in_deck": not_in_deck,
            "untagged": out["untagged"], "block_count": len(out["blocks"])}


def edit_block(ref: str, name: str, purpose: str | None = None, rename: str | None = None,
               add: list[str] | None = None, remove: list[str] | None = None, accept: bool | None = None) -> dict:
    """Change one block: purpose, name, members, or accept a suggestion. Creates the block if it is new."""
    d = _load(ref)
    b = d.block(name) or d.upsert_block(name, suggested=False)
    if rename and rename.strip().lower() != b["name"].lower():
        if d.block(rename):
            raise BadRequest(f"A block named '{rename}' already exists")
        b["name"] = rename.strip()
    if purpose is not None:
        b["purpose"] = purpose
    added, missing = _resolve_members(d, add or [])
    for c in added:
        if c not in b["cards"]:
            b["cards"].append(c)
    rm = {c.lower() for c in _names(remove or [])}
    b["cards"] = [c for c in b["cards"] if c.lower() not in rm]
    if accept is not None:
        b["suggested"] = not accept
    d.log("blocks", [b["name"]], "blocks", "edited block")
    d.save()
    return {"block": b, "not_in_deck": missing}


def delete_block(ref: str, name: str) -> dict:
    d = _load(ref)
    b = d.block(name)
    if not b:
        raise NotFound(f"No block '{name}'")
    d.blocks.remove(b)
    d.log("blocks", [b["name"]], "blocks", "deleted block")
    d.save()
    return {"deleted": b["name"]}


def review_suggestions(ref: str, accept: list[str] | None = None, dismiss_rest: bool = False) -> dict:
    """Accept named suggestions (or all when accept is None and dismiss_rest is False); optionally drop the others."""
    d = _load(ref)
    names = {n.lower() for n in accept} if accept is not None else None
    kept, dropped = [], []
    for b in list(d.blocks):
        if not b.get("suggested"):
            continue
        if names is None or b["name"].lower() in names:
            b["suggested"] = False
            kept.append(b["name"])
        elif dismiss_rest:
            d.blocks.remove(b)
            dropped.append(b["name"])
    d.log("blocks", kept, "blocks", f"accepted {len(kept)}, dismissed {len(dropped)} suggested block(s)")
    d.save()
    return {"accepted": kept, "dismissed": dropped}


def deck_oracle(ref: str, max_text: int = 350) -> dict:
    """Compact text of every card in the deck (commanders + mainboard) for reading the whole list at once."""
    d = _load(ref)
    found, missing = scryfall.collection(_in_deck(d))
    lines = []
    for n in _in_deck(d):
        c = found.get(n)
        if not c:
            continue
        text = (c.get("oracle_text") or "").replace("\n", " / ")
        if len(text) > max_text:
            text = text[:max_text] + "…"
        tag = " [COMMANDER]" if n in d.commanders else ""
        qty = d.boards["mainboard"].get(n, 1)
        lines.append(f"{qty}x {n}{tag} | {c.get('mana_cost') or '-'} | {c.get('type_line')} | {text}")
    return {"deck": d.slug, "notes": d.notes, "cards": lines, "not_found": missing}


# ---------------- combos (Commander Spellbook) ----------------

def combos(ref: str, almost_limit: int = 40) -> dict:
    """Combos in the deck (mainboard + commanders), near-misses, and Spellbook's bracket estimate.

    - included: every combo whose pieces are all in the deck, with power flags (two-card, lock, extra turns...)
    - maybeboard_completes: near-misses where every missing piece is already on the maybeboard
      (promoting those cards would add a combo, possibly by accident)
    - almost: combos one card away, most popular first
    """
    d = _load(ref)
    main = dict(d.boards["mainboard"])
    found = spellbook.find_combos(list(d.commanders), main)
    try:
        est = spellbook.estimate_bracket(list(d.commanders), main)
    except HttpError:
        est = {"tag": None, "label": None, "combo_flags": {}}
    flags = est.pop("combo_flags", {})
    for c in found["included"]:
        c["flags"] = flags.get(c["id"], {})
    maybe = set(d.boards["maybeboard"])
    almost = sorted(found["almost"], key=lambda c: -c["popularity"])
    completes = [c for c in almost if c["missing"] and all(m in maybe for m in c["missing"])]
    return {
        "deck": d.slug,
        "identity": found["identity"],
        "bracket_estimate": est,
        # most dangerous first: two-card combos, then ones that win the game, then fewest pieces
        "included": sorted(found["included"], key=lambda c: (not c["flags"].get("two_card"), not c["wins"], len(c["cards"]))),
        "maybeboard_completes": completes,
        "almost": [c for c in almost if c not in completes][:almost_limit],
        "almost_total": len(almost),
        "almost_other_colors": found["almost_other_colors"],
        "source": {"name": "Commander Spellbook", "url": spellbook.SITE},
    }


def history(ref: str, n: int = 20) -> list[dict]:
    return _load(ref).history[-n:]


def analyze(ref: str, role_cards: bool = False) -> dict:
    res = analysis.analyze(_load(ref))
    if not role_cards:
        res.pop("role_cards", None)
    return res


def diff(ref: str) -> dict:
    d = _load(ref)
    if not d.remote:
        return {"error": "No remote snapshot. Import with a source URL or mark-synced first."}
    return diff_boards(d.remote, boards_with_commanders(d))


# ---------------- recommendations ----------------

def recommend_cards(deck: str | None = None, commanders: list[str] | None = None, colors: str | None = None,
                    themes: list[str] | None = None, queries: list[str] | None = None, roles: list[str] | None = None,
                    types: list[str] | None = None, text: str | None = None, max_usd: float | None = None,
                    no_game_changers: bool = False, new_only: bool = False, since: str | None = None,
                    include_lands: bool = True, budget_page: str | None = None, limit: int = 60,
                    with_text: bool = True) -> dict:
    bad_roles = set(roles or []) - set(analysis.ROLE_PATTERNS)
    if bad_roles:
        raise BadRequest(f"Unknown role(s) {sorted(bad_roles)}; valid: {sorted(analysis.ROLE_PATTERNS)}")
    req = recommend.Request(
        commanders=list(commanders or []), colors=colors, themes=list(themes or []), queries=list(queries or []),
        deck=_load(deck) if deck else None, limit=limit, max_usd=max_usd, no_game_changers=no_game_changers,
        types=list(types or []), roles=list(roles or []), text=text, new_only=new_only, since=since,
        include_lands=include_lands, budget_page=budget_page,
    )
    res = recommend.recommend(req)
    if not with_text:
        for c in res["candidates"]:
            c.pop("oracle_text", None)
    return res


def find_commanders(text: str | None = None, colors: str | None = None, theme: str | None = None,
                    limit: int = 25) -> dict:
    return recommend.find_commanders(text=text, colors=colors, theme=theme, limit=limit)


# ---------------- EDHREC passthrough ----------------

def edhrec_commander(commanders: list[str] | str, theme: str | None = None, budget: str | None = None,
                     per_list: int = 15) -> dict:
    return edhrec.summarize_page(edhrec.commander(commanders, theme=theme, budget=budget), per_list=per_list)


def edhrec_theme(slug: str, colors: str | None = None, per_list: int = 20) -> dict:
    return edhrec.summarize_page(edhrec.theme(slug, colors), per_list=per_list)


def edhrec_themes(limit: int = 500) -> list[dict]:
    return edhrec.list_themes(limit)


def edhrec_average(commanders: list[str] | str, budget: str | None = None) -> dict:
    return edhrec.average_deck(commanders, budget=budget)


def edhrec_combos(commanders: list[str] | str, limit: int = 20) -> list[dict]:
    return edhrec.combos(commanders, limit=limit)


# ---------------- publishing ----------------

def publish_plan(ref: str) -> dict:
    """Text + diff for pasting into Moxfield's Bulk Edit (or any host's text import)."""
    return moxfield.push_plan(_load(ref))


def mark_synced(ref: str) -> dict:
    d = _load(ref)
    moxfield.mark_synced(d)
    d.save()
    return {"synced": d.slug}


def link_source(ref: str, url: str) -> dict:
    d = _load(ref)
    if "moxfield.com" in url:
        d.moxfield_id = moxfield.public_id(url)
        d.sources["moxfield"] = moxfield.deck_url(d.moxfield_id)
    elif "archidekt.com" in url:
        d.sources["archidekt"] = archidekt.deck_url(archidekt.deck_id(url))
    else:
        d.sources["url"] = url
    d.save()
    return {"slug": d.slug, "sources": d.sources}


__all__ = [n for n in dir() if not n.startswith("_") and n not in ("BOARDS", "Deck", "slugify")]
