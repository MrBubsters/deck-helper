"""Command line interface. Output is JSON (agent-friendly) unless noted.

Run `./dh --help` or `./dh <group> --help`.
"""

from __future__ import annotations

import argparse
import json
import sys

from . import analysis, edhrec, moxfield, recommend, scryfall, service
from .deck import Deck, boards_with_commanders, diff_boards
from .http import HttpError, cache


def emit(obj) -> None:
    json.dump(obj, sys.stdout, indent=2, ensure_ascii=False, default=list)
    sys.stdout.write("\n")


def brief(c: dict) -> str:
    bits = [f"{c['score']:.2f}", c["name"], f"[{c['mana_cost'] or '-'}]", c["type_line"] or ""]
    if c.get("usd") is not None:
        bits.append(f"${c['usd']:.2f}")
    if c.get("game_changer"):
        bits.append("GC")
    if c.get("roles"):
        bits.append("{" + ",".join(c["roles"]) + "}")
    return "  ".join(bits) + "\n      " + "; ".join(c["why"])


def _names(args_names: list[str]) -> list[str]:
    # Accept "Card A" "Card B" or a single "Card A; Card B" / newline list.
    out = []
    for n in args_names:
        out += [x.strip() for x in n.replace("\n", ";").split(";") if x.strip()]
    return out


# ---------------- handlers ----------------

def cmd_card(a):
    if len(a.names) == 1 and not a.fuzzy:
        try:
            return emit(scryfall.named(a.names[0]))
        except HttpError:
            return emit(scryfall.named(a.names[0], fuzzy=True))
    if a.fuzzy:
        return emit([scryfall.named(n, fuzzy=True) for n in _names(a.names)])
    found, missing = scryfall.collection(_names(a.names))
    emit({"cards": list(found.values()), "not_found": missing})


def cmd_search(a):
    res = scryfall.search(a.query, limit=a.limit, order=a.order)
    if a.brief:
        for c in res:
            print(f"{c['name']}  [{c['mana_cost']}]  {c['type_line']}  rank={c['edhrec_rank']}  ${c['usd']}")
    else:
        emit(res)


def cmd_edhrec(a):
    if a.edh == "commander":
        page = edhrec.commander(a.commanders, theme=a.theme, budget=a.budget)
        emit(edhrec.summarize_page(page, per_list=a.per_list))
    elif a.edh == "theme":
        page = edhrec.theme(a.slug, a.colors)
        emit(edhrec.summarize_page(page, per_list=a.per_list))
    elif a.edh == "themes":
        emit(edhrec.list_themes(a.limit))
    elif a.edh == "average":
        emit(edhrec.average_deck(a.commanders, budget=a.budget))
    elif a.edh == "combos":
        emit(edhrec.combos(a.commanders, limit=a.limit))


def cmd_commanders(a):
    emit(recommend.find_commanders(text=a.text, colors=a.colors, theme=a.theme, limit=a.limit))


def cmd_recommend(a):
    deck = Deck.load(a.deck) if a.deck else None
    req = recommend.Request(
        commanders=a.commander or [], colors=a.colors, themes=a.theme or [], queries=a.query or [],
        deck=deck, limit=a.limit, max_usd=a.max_usd, no_game_changers=a.no_game_changers,
        types=a.type or [], roles=a.role or [], text=a.text, new_only=a.new, since=a.since,
        include_lands=not a.no_lands, budget_page=a.budget_page,
    )
    res = recommend.recommend(req)
    if a.brief:
        for w in res.get("warnings", []):
            print(f"! {w}")
        print(f"pool={res.get('pool_size')}  colors={res.get('color_identity')}  showing {len(res['candidates'])}")
        for c in res["candidates"]:
            print(brief(c))
    else:
        if a.no_text:
            for c in res["candidates"]:
                c.pop("oracle_text", None)
        emit(res)


def cmd_deck(a):
    s = a.deck_cmd
    if s == "list":
        return emit(Deck.list_all())
    if s == "new":
        d = Deck(name=a.name, commanders=_names(a.commander or []), slug=a.slug or "")
        if d.path.exists() and not a.force:
            sys.exit(f"Deck {d.slug} exists (use --force to overwrite)")
        if a.from_average:
            avg = edhrec.average_deck(d.commanders)
            for section, entries in avg["cards"].items():
                for name, qty in entries:
                    if name not in d.commanders:
                        d.boards["mainboard"][name] = d.boards["mainboard"].get(name, 0) + qty
            d.log("seed", [], "mainboard", "seeded from EDHREC average deck")
        d.notes = a.notes or ""
        d.log("create", [], "all", a.notes or "")
        d.save()
        return emit({"created": str(d.path), "cards": d.count()})
    if s == "import-url":
        try:
            return emit(service.import_url(a.url, name=a.name, force=a.force))
        except (service.BadRequest, service.NotFound) as e:
            sys.exit(str(e))
    if s == "import":
        text = sys.stdin.read() if a.file == "-" else open(a.file).read()
        d = Deck.from_text(text, a.name, commanders=_names(a.commander or []))
        if a.slug:
            d.slug = a.slug
        d.moxfield_id = moxfield.public_id(a.moxfield_id) if a.moxfield_id else None
        if d.moxfield_id or a.as_synced:
            moxfield.mark_synced(d)
        d.log("import", [], "all", f"imported from {a.file}")
        d.save()
        return emit({"imported": str(d.path), "commanders": d.commanders, "cards": d.count()})

    d = Deck.load(a.deck)
    if s == "show":
        if a.text:
            return print(d.to_text(), end="")
        out = d.to_dict()
        out["card_count"] = d.count()
        out.pop("remote")
        out["history"] = out["history"][-10:]
        return emit(out)
    if s == "add":
        names = _names(a.cards)
        found, missing = scryfall.collection(names)
        canonical = [found[n]["name"] for n in names if n in found]
        d.add(canonical, a.board, reason=a.reason or "")
        d.save()
        return emit({"added": canonical, "not_found": missing, "board": a.board, "count": d.count()})
    if s == "remove":
        removed, missing = d.remove(_names(a.cards), a.board, reason=a.reason or "")
        d.save()
        return emit({"removed": removed, "not_in_board": missing, "count": d.count()})
    if s == "move":
        moved = d.move(_names(a.cards), a.src, a.dst, reason=a.reason or "")
        d.save()
        return emit({"moved": moved, "from": a.src, "to": a.dst})
    if s == "set-commander":
        d.commanders = _names(a.commanders)
        for c in d.commanders:
            d.boards["mainboard"].pop(c, None)
        d.log("set-commander", d.commanders, "commanders", "")
        d.save()
        return emit({"commanders": d.commanders})
    if s == "note":
        d.notes = (d.notes + "\n" if d.notes and a.append else "") + a.text
        d.save()
        return emit({"notes": d.notes})
    if s == "analyze":
        res = analysis.analyze(d)
        if not a.role_cards:
            res.pop("role_cards")
        return emit(res)
    if s == "export":
        return print(d.to_text(include_maybe=not a.no_maybe, tags=a.tags), end="")
    if s == "diff":
        if not d.remote:
            return emit({"error": "No remote snapshot. Pull from Moxfield or import with --moxfield-id first."})
        return emit(diff_boards(d.remote, boards_with_commanders(d)))
    if s == "history":
        return emit(d.history[-a.n:])
    if s == "oracle":
        return emit(service.deck_oracle(d.slug))
    if s == "combos":
        res = service.combos(d.slug, almost_limit=a.limit)
        if not a.brief:
            return emit(res)
        est = res["bracket_estimate"]
        print(f"Commander Spellbook estimate: {est.get('label')}  |  {len(res['included'])} combo(s) in deck, "
              f"{res['almost_total']} one card away")
        for c in res["included"]:
            flags = [k for k, v in c.get("flags", {}).items() if v is True and k != "relevant"]
            print(f"  IN  {' + '.join(x['name'] for x in c['cards'])}  ->  {'; '.join(c['produces'][:3])}"
                  + (f"  [{', '.join(flags)}]" if flags else "") + f"  {c['url']}")
        for c in res["maybeboard_completes"]:
            print(f"  MAYBE completes: {' + '.join(x['name'] for x in c['cards'])}  ->  {'; '.join(c['produces'][:2])}")
        for c in res["almost"]:
            print(f"  +1  add {', '.join(c['missing'])}: {' + '.join(x['name'] for x in c['cards'])}  ->  {'; '.join(c['produces'][:2])}")
        return
    if s == "blocks":
        return emit(service.get_blocks(d.slug))
    if s == "block":
        try:
            if a.delete:
                return emit(service.delete_block(d.slug, a.name))
            return emit(service.edit_block(d.slug, a.name, purpose=a.purpose, rename=a.rename,
                                           add=a.add or None, remove=a.remove or None,
                                           accept=True if a.accept else None))
        except (service.BadRequest, service.NotFound) as e:
            sys.exit(str(e))


def cmd_mox(a):
    try:
        if a.mox == "decks":
            return emit(moxfield.user_decks(a.username))
        if a.mox == "pull":
            d = moxfield.pull(a.ref, slug=a.slug)
            d.save()
            return emit({"pulled": str(d.path), "name": d.name, "commanders": d.commanders, "cards": d.count()})
        if a.mox == "pull-all":
            out = []
            for info in moxfield.user_decks(a.username):
                if a.format and info["format"] != a.format:
                    continue
                d = moxfield.pull(info["public_id"])
                d.save()
                out.append({"slug": d.slug, "name": d.name})
            return emit(out)
    except moxfield.MoxfieldUnavailable as e:
        sys.exit(f"Moxfield unavailable: {e}")
    if a.mox == "push":
        plan = moxfield.push_plan(Deck.load(a.deck))
        if a.text_only:
            return print(plan["bulk_edit_text"], end="")
        return emit(plan)
    if a.mox == "mark-synced":
        d = Deck.load(a.deck)
        moxfield.mark_synced(d)
        d.save()
        return emit({"synced": d.slug})
    if a.mox == "link":
        d = Deck.load(a.deck)
        d.moxfield_id = moxfield.public_id(a.ref)
        d.save()
        return emit({"deck": d.slug, "moxfield_url": moxfield.deck_url(d.moxfield_id)})


def cmd_cache(a):
    emit({"deleted": cache().clear(a.prefix)})


def cmd_paths(a):
    from . import config
    emit(config.paths())


# ---------------- parser ----------------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="dh", description="Commander deck helper: Scryfall + EDHREC + Moxfield")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("card", help="Scryfall card lookup (one or many names)")
    s.add_argument("names", nargs="+")
    s.add_argument("--fuzzy", action="store_true")
    s.set_defaults(fn=cmd_card)

    s = sub.add_parser("search", help="Scryfall search (full syntax), ordered by EDHREC rank")
    s.add_argument("query")
    s.add_argument("--limit", type=int, default=50)
    s.add_argument("--order", default="edhrec")
    s.add_argument("--brief", action="store_true")
    s.set_defaults(fn=cmd_search)

    e = sub.add_parser("edhrec", help="Raw EDHREC data")
    es = e.add_subparsers(dest="edh", required=True)
    x = es.add_parser("commander"); x.add_argument("commanders", nargs="+"); x.add_argument("--theme")
    x.add_argument("--budget", choices=["budget", "expensive"]); x.add_argument("--per-list", type=int, default=15)
    x = es.add_parser("theme"); x.add_argument("slug"); x.add_argument("--colors"); x.add_argument("--per-list", type=int, default=20)
    x = es.add_parser("themes"); x.add_argument("--limit", type=int, default=500)
    x = es.add_parser("average"); x.add_argument("commanders", nargs="+"); x.add_argument("--budget", choices=["budget", "expensive"])
    x = es.add_parser("combos"); x.add_argument("commanders", nargs="+"); x.add_argument("--limit", type=int, default=20)
    e.set_defaults(fn=cmd_edhrec)

    s = sub.add_parser("commanders", help="Find commanders for a mechanic/theme")
    s.add_argument("--text", help="Scryfall query fragment, e.g. 'o:\"sacrifice\" o:token'")
    s.add_argument("--colors", help="Color identity limit, e.g. BR")
    s.add_argument("--theme", help="EDHREC theme slug, e.g. aristocrats")
    s.add_argument("--limit", type=int, default=25)
    s.set_defaults(fn=cmd_commanders)

    s = sub.add_parser("recommend", help="Ranked card candidates from EDHREC + Scryfall")
    s.add_argument("--deck", help="Local deck slug: uses its commanders and excludes cards already in it")
    s.add_argument("--commander", action="append", help="Commander name (repeat for partners)")
    s.add_argument("--colors", help="Color identity when there's no commander (e.g. WB)")
    s.add_argument("--theme", action="append", help="EDHREC theme slug (repeatable)")
    s.add_argument("--query", action="append", help="Extra Scryfall query (repeatable); color filter auto-added")
    s.add_argument("--limit", type=int, default=60)
    s.add_argument("--max-usd", type=float)
    s.add_argument("--no-game-changers", action="store_true")
    s.add_argument("--type", action="append", help="Type-line filter, e.g. Creature (repeatable, OR)")
    s.add_argument("--role", action="append", choices=sorted(analysis.ROLE_PATTERNS), help="Role filter (repeatable, OR)")
    s.add_argument("--text", help="Regex that oracle text/type line must match")
    s.add_argument("--new", action="store_true", help="Only EDHREC 'new cards' (or use --since)")
    s.add_argument("--since", help="Only cards released on/after YYYY-MM-DD")
    s.add_argument("--no-lands", action="store_true")
    s.add_argument("--budget-page", choices=["budget", "expensive"])
    s.add_argument("--brief", action="store_true", help="Human-readable one-liners")
    s.add_argument("--no-text", action="store_true", help="Drop oracle text from JSON")
    s.set_defaults(fn=cmd_recommend)

    d = sub.add_parser("deck", help="Local deck store")
    ds = d.add_subparsers(dest="deck_cmd", required=True)
    ds.add_parser("list")
    x = ds.add_parser("new"); x.add_argument("name"); x.add_argument("--commander", action="append")
    x.add_argument("--slug"); x.add_argument("--notes"); x.add_argument("--from-average", action="store_true")
    x.add_argument("--force", action="store_true")
    x = ds.add_parser("import", help="Import text decklist (Moxfield/MTGO/Arena format); '-' for stdin")
    x.add_argument("file"); x.add_argument("--name", required=True); x.add_argument("--commander", action="append")
    x.add_argument("--slug"); x.add_argument("--moxfield-id"); x.add_argument("--as-synced", action="store_true")
    x = ds.add_parser("import-url", help="Import from a deck host URL (Archidekt works; Moxfield needs an approved UA)")
    x.add_argument("url"); x.add_argument("--name"); x.add_argument("--force", action="store_true")
    x = ds.add_parser("show"); x.add_argument("deck"); x.add_argument("--text", action="store_true")
    for name in ("add", "remove"):
        x = ds.add_parser(name); x.add_argument("deck"); x.add_argument("cards", nargs="+")
        x.add_argument("--board", default="mainboard", choices=["mainboard", "maybeboard", "sideboard"])
        x.add_argument("--reason")
    x = ds.add_parser("move"); x.add_argument("deck"); x.add_argument("cards", nargs="+")
    x.add_argument("--src", default="maybeboard"); x.add_argument("--dst", default="mainboard"); x.add_argument("--reason")
    x = ds.add_parser("set-commander"); x.add_argument("deck"); x.add_argument("commanders", nargs="+")
    x = ds.add_parser("note"); x.add_argument("deck"); x.add_argument("text"); x.add_argument("--append", action="store_true")
    x = ds.add_parser("analyze"); x.add_argument("deck"); x.add_argument("--role-cards", action="store_true")
    x = ds.add_parser("export"); x.add_argument("deck"); x.add_argument("--no-maybe", action="store_true")
    x.add_argument("--tags", action="store_true", help="append blocks as Moxfield #tags")
    x = ds.add_parser("diff"); x.add_argument("deck")
    x = ds.add_parser("history"); x.add_argument("deck"); x.add_argument("-n", type=int, default=20)
    x = ds.add_parser("oracle", help="Compact oracle text of every card in the deck"); x.add_argument("deck")
    x = ds.add_parser("combos", help="Combos in the deck and one card away (Commander Spellbook)")
    x.add_argument("deck"); x.add_argument("--limit", type=int, default=15); x.add_argument("--brief", action="store_true")
    x = ds.add_parser("blocks", help="Show the deck's blocks (overlapping goal groups) and untagged cards"); x.add_argument("deck")
    x = ds.add_parser("block", help="Create/edit/delete one block")
    x.add_argument("deck"); x.add_argument("name"); x.add_argument("--purpose"); x.add_argument("--rename")
    x.add_argument("--add", nargs="+", default=[]); x.add_argument("--remove", nargs="+", default=[])
    x.add_argument("--accept", action="store_true", help="accept a suggested block"); x.add_argument("--delete", action="store_true")
    d.set_defaults(fn=cmd_deck)

    m = sub.add_parser("mox", help="Moxfield sync")
    ms = m.add_subparsers(dest="mox", required=True)
    x = ms.add_parser("decks"); x.add_argument("username", nargs="?")
    x = ms.add_parser("pull"); x.add_argument("ref", help="Moxfield URL or public id"); x.add_argument("--slug")
    x = ms.add_parser("pull-all"); x.add_argument("username", nargs="?"); x.add_argument("--format", default="commander")
    x = ms.add_parser("push"); x.add_argument("deck"); x.add_argument("--text-only", action="store_true")
    x = ms.add_parser("mark-synced"); x.add_argument("deck")
    x = ms.add_parser("link"); x.add_argument("deck"); x.add_argument("ref")
    m.set_defaults(fn=cmd_mox)

    s = sub.add_parser("paths", help="Show where decks, cache and config live")
    s.set_defaults(fn=cmd_paths)

    c = sub.add_parser("cache", help="Clear cached HTTP responses")
    c.add_argument("prefix", nargs="?", default="")
    c.set_defaults(fn=cmd_cache)
    return p


def main(argv: list[str] | None = None) -> None:
    args = build_parser().parse_args(argv)
    try:
        args.fn(args)
    except FileNotFoundError as e:
        sys.exit(str(e))
    except HttpError as e:
        sys.exit(f"HTTP error {e.status}: {e.url}")
