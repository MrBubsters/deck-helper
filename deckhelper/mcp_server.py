"""MCP server exposing deck-helper to any agent (Claude Desktop, Claude Code, Cursor, ...).

Run:  dh-mcp                      (stdio, for desktop clients)
      dh-mcp --http --port 8765   (streamable HTTP, for the web app or remote agents)

Every tool is a thin wrapper over deckhelper.service; the CLI and the web API use the same functions.
Requires the `mcp` extra:  pip install "deck-helper[mcp]"
"""

from __future__ import annotations

import argparse
from typing import Any, TypedDict

from . import service
from .http import HttpError

try:
    from mcp.server.mcpserver import MCPServer
except ImportError as e:  # pragma: no cover
    raise SystemExit("The MCP server needs the 'mcp' package: pip install 'deck-helper[mcp]'") from e

INSTRUCTIONS = """deck-helper: a Commander (EDH) deckbuilding engine.

Data: Scryfall (card text, legality, prices, images, Game Changers), EDHREC (synergy, inclusion %, trends,
themes, average decks, combos). Decks live in a local store and are the source of truth; Moxfield/Archidekt
are import sources and publish targets.

Rules of thumb for agents:
- Read oracle text before recommending; the score from recommend_cards is a ranking aid, not a decision.
- Commander decks are exactly 100 cards including commanders. Pair every add with a cut.
- Always give a `reason` when adding/removing cards; the deck history is the user's audit trail.
- Put suggestions on the maybeboard unless the user asked you to change the mainboard.
- Read the deck's notes (its plan) with get_deck before suggesting changes.
"""

class BlockSpec(TypedDict):
    name: str
    purpose: str
    cards: list[str]


server = MCPServer(name="deck-helper", instructions=INSTRUCTIONS, version="0.2.0")


def _wrap(fn, *a, **kw) -> Any:
    try:
        return fn(*a, **kw)
    except service.NotFound as e:
        return {"error": "not_found", "message": str(e)}
    except service.BadRequest as e:
        return {"error": "bad_request", "message": str(e)}
    except HttpError as e:
        return {"error": "upstream_http", "status": e.status, "url": e.url}


# ---------------- cards ----------------

@server.tool()
def card_lookup(names: list[str]) -> dict:
    """Look up cards on Scryfall by exact name (fuzzy fallback). Returns oracle text, cost, type, color identity,
    Commander legality, Game Changer flag, EDHREC rank, USD price and image URLs. Up to 75 names per call."""
    return _wrap(service.cards, names)


@server.tool()
def card_search(query: str, limit: int = 50, order: str = "edhrec") -> dict:
    """Scryfall search with full Scryfall syntax (e.g. 'o:"whenever a creature you control dies" id<=BR legal:commander').
    Ordered by EDHREC rank by default so the most-played matches come first."""
    return {"cards": _wrap(service.search, query, limit=limit, order=order)}


# ---------------- decks ----------------

@server.tool()
def list_decks() -> dict:
    """List all local decks with slug, name, commanders, card count and linked sources."""
    return {"decks": _wrap(service.list_decks)}


@server.tool()
def get_deck(deck: str, with_cards: bool = False, history: int = 10) -> dict:
    """Read a deck: name, commanders, notes (the deck's plan), boards (mainboard/maybeboard/sideboard as
    {card: qty}) and recent history. with_cards=True also returns Scryfall data for every card."""
    return _wrap(service.get_deck, deck, with_cards=with_cards, history=history)


@server.tool()
def deck_text(deck: str, include_maybe: bool = True, tags: bool = False) -> str:
    """The deck as plain text in the format Moxfield, Archidekt, ManaBox and Arena all accept.
    tags=True appends accepted blocks as Moxfield ` #Tag` suffixes."""
    try:
        return service.deck_text(deck, include_maybe=include_maybe, tags=tags)
    except service.NotFound as e:
        return f"error: {e}"


@server.tool()
def create_deck(name: str, commanders: list[str] | None = None, notes: str = "", from_average: bool = False,
                force: bool = False) -> dict:
    """Create a new Commander deck. `notes` is the plan (win conditions, synergies, bracket/budget) and should
    always be filled in. from_average=True seeds it with EDHREC's average list as a skeleton."""
    return _wrap(service.create_deck, name, commanders=commanders, notes=notes, from_average=from_average, force=force)


@server.tool()
def import_deck_text(text: str, name: str, commanders: list[str] | None = None, source_url: str | None = None,
                     force: bool = False) -> dict:
    """Import a deck from pasted text (Moxfield/MTGO/Arena formats; 'Commander', 'Deck', 'Sideboard', 'Maybeboard'
    section headers understood). Pass the deck's Moxfield URL as source_url to link it for later publishing."""
    return _wrap(service.import_text, text, name, commanders=commanders, source_url=source_url, force=force)


@server.tool()
def import_deck_url(url: str, name: str | None = None, force: bool = False) -> dict:
    """Import a deck from a host URL. Archidekt URLs work directly. Moxfield URLs work only with an approved
    User-Agent configured; otherwise ask the user to export as text and use import_deck_text."""
    return _wrap(service.import_url, url, name=name, force=force)


@server.tool()
def add_cards(deck: str, names: list[str], board: str = "mainboard", reason: str = "") -> dict:
    """Add cards (names resolved through Scryfall; unknown names come back in not_found). board is mainboard,
    maybeboard or sideboard. Always give a reason."""
    return _wrap(service.add_cards, deck, names, board=board, reason=reason)


@server.tool()
def remove_cards(deck: str, names: list[str], board: str = "mainboard", reason: str = "") -> dict:
    """Remove one copy of each named card from a board. Always give a reason."""
    return _wrap(service.remove_cards, deck, names, board=board, reason=reason)


@server.tool()
def move_cards(deck: str, names: list[str], src: str = "maybeboard", dst: str = "mainboard", reason: str = "") -> dict:
    """Move cards between boards (e.g. promote from maybeboard to mainboard)."""
    return _wrap(service.move_cards, deck, names, src=src, dst=dst, reason=reason)


@server.tool()
def set_commanders(deck: str, commanders: list[str]) -> dict:
    """Set the deck's commander(s) (partners/backgrounds: pass both)."""
    return _wrap(service.set_commanders, deck, commanders)


@server.tool()
def set_notes(deck: str, text: str, append: bool = False) -> dict:
    """Set or append to the deck's notes: its plan, win conditions, constraints. Agents read this before suggesting."""
    return _wrap(service.set_notes, deck, text, append=append)


@server.tool()
def deck_history(deck: str, n: int = 20) -> dict:
    """Recent changes to the deck with reasons."""
    return {"history": _wrap(service.history, deck, n=n)}


@server.tool()
def analyze_deck(deck: str, role_cards: bool = False) -> dict:
    """Deck health: card count, curve, type counts, role counts (ramp/draw/removal/wipe/...), role gaps vs.
    typical Commander targets, Game Changers, estimated price, legality/color-identity/singleton issues.
    role_cards=True lists which cards fill each role (useful for choosing cuts)."""
    return _wrap(service.analyze, deck, role_cards=role_cards)


# ---------------- blocks ----------------

@server.tool()
def deck_oracle(deck: str) -> dict:
    """Every card in the deck (commanders + mainboard) as one compact line each: qty, name, cost, type,
    oracle text. Use this to read a whole list at once (e.g. before proposing blocks); much smaller than
    get_deck(with_cards=True)."""
    return _wrap(service.deck_oracle, deck)


@server.tool()
def get_blocks(deck: str) -> dict:
    """The deck's blocks: overlapping groups of cards that each achieve one goal feeding the overall
    strategy (like Moxfield tags). Returns each block's name, purpose, cards and whether it is still a
    suggestion, plus the cards that belong to no block."""
    return _wrap(service.get_blocks, deck)


@server.tool()
def set_blocks(deck: str, blocks: list[BlockSpec], suggested: bool = True, replace_suggested: bool = True) -> dict:
    """Write several blocks in one call. Each block: {"name": short label, "purpose": one sentence on the
    goal it achieves and how it feeds the strategy, "cards": [card names in the deck]}. Cards should appear
    in several blocks when they serve several purposes. By default these are saved as suggestions the user
    reviews, replacing earlier suggestions; accepted blocks are never overwritten (their names come back in
    `conflicts`; use edit_block to change them)."""
    return _wrap(service.set_blocks, deck, [dict(b) for b in blocks], suggested=suggested, replace_suggested=replace_suggested)


@server.tool()
def edit_block(deck: str, name: str, purpose: str | None = None, rename: str | None = None,
               add: list[str] | None = None, remove: list[str] | None = None, accept: bool | None = None) -> dict:
    """Change one block: purpose, rename, add/remove cards, or accept=True to accept a suggestion.
    Creates the block (accepted) if no block has that name."""
    return _wrap(service.edit_block, deck, name, purpose=purpose, rename=rename, add=add, remove=remove, accept=accept)


@server.tool()
def delete_block(deck: str, name: str) -> dict:
    """Delete a block (the cards stay in the deck)."""
    return _wrap(service.delete_block, deck, name)


# ---------------- combos ----------------

@server.tool()
def find_combos(deck: str, almost_limit: int = 20) -> dict:
    """Combos in the deck from Commander Spellbook (commanders + mainboard): every combo whose pieces are all
    present, with what it produces (e.g. infinite mana, each opponent loses), step-by-step instructions,
    prerequisites and power flags (two_card, lock, extra_turns, mass_land_denial); combos one card away
    (`almost`, most popular first); `maybeboard_completes`: near-misses completed by cards already on the
    maybeboard; and Spellbook's bracket estimate for the deck. Use it to spot accidental combos that push a
    deck above its intended power level, or to suggest combo pieces. Credit Commander Spellbook when citing it."""
    return _wrap(service.combos, deck, almost_limit=almost_limit)


# ---------------- recommendations ----------------

@server.tool()
def recommend_cards(deck: str | None = None, commanders: list[str] | None = None, colors: str | None = None,
                    themes: list[str] | None = None, queries: list[str] | None = None, roles: list[str] | None = None,
                    types: list[str] | None = None, text: str | None = None, max_usd: float | None = None,
                    no_game_changers: bool = False, new_only: bool = False, since: str | None = None,
                    include_lands: bool = True, budget_page: str | None = None, limit: int = 40,
                    with_text: bool = True) -> dict:
    """Ranked card candidates from EDHREC + Scryfall. Give `deck` (uses its commanders, excludes cards it has)
    or `commanders`, or `colors` + `themes` when there is no commander yet.
    Filters: themes (EDHREC theme slugs), queries (Scryfall syntax), roles (ramp, draw, removal, wipe, tutor,
    counterspell, protection, recursion, tokens, sac_outlet), types (Creature, Instant, ...), text (regex on
    oracle text), max_usd, no_game_changers, new_only / since (YYYY-MM-DD) for recent cards.
    score = synergy + 0.6*inclusion + 0.15/theme page + bonus if new/trending; `why` explains each score.
    High synergy with low inclusion = niche card for this commander; read those closely."""
    return _wrap(service.recommend_cards, deck=deck, commanders=commanders, colors=colors, themes=themes,
                 queries=queries, roles=roles, types=types, text=text, max_usd=max_usd,
                 no_game_changers=no_game_changers, new_only=new_only, since=since, include_lands=include_lands,
                 budget_page=budget_page, limit=limit, with_text=with_text)


@server.tool()
def find_commanders(text: str | None = None, colors: str | None = None, theme: str | None = None, limit: int = 25) -> dict:
    """Find commanders for a mechanic or theme: EDHREC top/new commanders for a theme slug plus a Scryfall
    oracle-text search (text is a Scryfall fragment, e.g. 'o:sacrifice o:token'; colors like 'BR')."""
    return _wrap(service.find_commanders, text=text, colors=colors, theme=theme, limit=limit)


# ---------------- EDHREC ----------------

@server.tool()
def edhrec_commander(commanders: list[str], theme: str | None = None, budget: str | None = None, per_list: int = 15) -> dict:
    """EDHREC commander page: themes available for this commander and its card lists (high synergy, top cards,
    new cards, by type). budget is 'budget' or 'expensive'."""
    return _wrap(service.edhrec_commander, commanders, theme=theme, budget=budget, per_list=per_list)


@server.tool()
def edhrec_theme(slug: str, colors: str | None = None, per_list: int = 20) -> dict:
    """EDHREC theme page (e.g. 'aristocrats'), optionally for one color identity (e.g. 'WB')."""
    return _wrap(service.edhrec_theme, slug, colors=colors, per_list=per_list)


@server.tool()
def edhrec_themes(limit: int = 500) -> dict:
    """All EDHREC theme slugs with deck counts."""
    return {"themes": _wrap(service.edhrec_themes, limit)}


@server.tool()
def edhrec_average_deck(commanders: list[str], budget: str | None = None) -> dict:
    """EDHREC's average decklist for a commander."""
    return _wrap(service.edhrec_average, commanders, budget=budget)


@server.tool()
def edhrec_combos(commanders: list[str], limit: int = 20) -> dict:
    """Popular combos for the commander (cards, results, how many decks run them)."""
    return {"combos": _wrap(service.edhrec_combos, commanders, limit=limit)}


# ---------------- publishing ----------------

@server.tool()
def publish_plan(deck: str) -> dict:
    """What to paste into Moxfield's Bulk Edit (or any host's text import) plus the changes since the last sync.
    Hosts have no supported write APIs; the user (or a browser tool in their session) does the paste."""
    return _wrap(service.publish_plan, deck)


@server.tool()
def mark_synced(deck: str) -> dict:
    """Record that the host now matches the local deck, so future diffs are relative to this state."""
    return _wrap(service.mark_synced, deck)


@server.tool()
def link_source(deck: str, url: str) -> dict:
    """Link a deck to its Moxfield/Archidekt URL."""
    return _wrap(service.link_source, deck, url)


# ---------------- resources ----------------

@server.resource("deck://{slug}", mime_type="text/plain", description="A deck as plain text")
def deck_resource(slug: str) -> str:
    return service.deck_text(slug)


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dh-mcp", description="deck-helper MCP server")
    p.add_argument("--http", action="store_true", help="Serve streamable HTTP instead of stdio")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8765)
    a = p.parse_args(argv)
    if a.http:
        server.run(transport="streamable-http", host=a.host, port=a.port)
    else:
        server.run(transport="stdio")


if __name__ == "__main__":
    main()
