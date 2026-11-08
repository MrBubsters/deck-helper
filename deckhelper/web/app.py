"""Local-first web app: a JSON API over deckhelper.service plus the built React UI.

Run:  dh-web [--port 8787] [--no-browser]
Dev:  dh-web  +  (cd web && npm run dev)   -> Vite proxies /api to this server.

Requires the `web` extra:  pip install "deck-helper[web]"
"""

from __future__ import annotations

import argparse
import json
import threading
import webbrowser
from pathlib import Path
from typing import Any

from .. import config, service
from ..http import HttpError
from .agent import agent

try:
    from fastapi import Body, FastAPI, HTTPException, Query, Request
    from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
    from fastapi.staticfiles import StaticFiles
except ImportError as e:  # pragma: no cover
    raise SystemExit("The web app needs FastAPI: pip install 'deck-helper[web]'") from e

STATIC = Path(__file__).parent / "static"

app = FastAPI(title="deck-helper", version="0.2.0", docs_url="/api/docs", openapi_url="/api/openapi.json")


@app.exception_handler(service.NotFound)
async def _nf(_: Request, e: service.NotFound):
    return JSONResponse({"error": "not_found", "message": str(e)}, status_code=404)


@app.exception_handler(service.BadRequest)
async def _br(_: Request, e: service.BadRequest):
    return JSONResponse({"error": "bad_request", "message": str(e)}, status_code=400)


@app.exception_handler(HttpError)
async def _http(_: Request, e: HttpError):
    return JSONResponse({"error": "upstream_http", "status": e.status, "url": e.url}, status_code=502)


def _list(v: str | None) -> list[str]:
    return [x.strip() for x in v.split(",") if x.strip()] if v else []


# ---------------- cards ----------------

@app.get("/api/cards")
def cards(names: str = Query(..., description="semicolon-separated names")):
    return service.cards(names)


@app.get("/api/search")
def search(q: str, limit: int = 60, order: str = "edhrec"):
    return {"cards": service.search(q, limit=limit, order=order)}


@app.get("/api/autocomplete")
def autocomplete(q: str):
    return {"names": service.autocomplete(q) if len(q) >= 2 else []}


# ---------------- decks ----------------

@app.get("/api/decks")
def list_decks():
    return {"decks": service.list_decks()}


@app.post("/api/decks")
def create_deck(body: dict[str, Any] = Body(...)):
    return service.create_deck(body["name"], commanders=body.get("commanders"), notes=body.get("notes", ""),
                               from_average=bool(body.get("from_average")), force=bool(body.get("force")))


@app.post("/api/decks/import-text")
def import_text(body: dict[str, Any] = Body(...)):
    return service.import_text(body["text"], body["name"], commanders=body.get("commanders"),
                               source_url=body.get("source_url"), force=bool(body.get("force")))


@app.post("/api/decks/import-url")
def import_url(body: dict[str, Any] = Body(...)):
    return service.import_url(body["url"], name=body.get("name"), force=bool(body.get("force")))


@app.get("/api/decks/{slug}")
def get_deck(slug: str, cards: bool = True, history: int = 20):
    return service.get_deck(slug, with_cards=cards, history=history)


@app.delete("/api/decks/{slug}")
def delete_deck(slug: str):
    return service.delete_deck(slug)


@app.patch("/api/decks/{slug}")
def patch_deck(slug: str, body: dict[str, Any] = Body(...)):
    out: dict[str, Any] = {}
    if "name" in body:
        out.update(service.rename_deck(slug, body["name"]))
    if "notes" in body:
        out.update(service.set_notes(slug, body["notes"], append=bool(body.get("append"))))
    if "commanders" in body:
        out.update(service.set_commanders(slug, body["commanders"]))
    return out


@app.get("/api/decks/{slug}/text", response_class=PlainTextResponse)
def deck_text(slug: str, maybe: bool = True, tags: bool = False):
    return service.deck_text(slug, include_maybe=maybe, tags=tags)


@app.get("/api/decks/{slug}/combos")
def deck_combos(slug: str, almost_limit: int = 40):
    return service.combos(slug, almost_limit=almost_limit)


@app.get("/api/decks/{slug}/blocks")
def get_blocks(slug: str):
    return service.get_blocks(slug)


@app.post("/api/decks/{slug}/blocks")
def edit_block(slug: str, body: dict[str, Any] = Body(...)):
    return service.edit_block(slug, body["name"], purpose=body.get("purpose"), rename=body.get("rename"),
                              add=body.get("add"), remove=body.get("remove"), accept=body.get("accept"))


@app.delete("/api/decks/{slug}/blocks/{name}")
def delete_block(slug: str, name: str):
    return service.delete_block(slug, name)


@app.post("/api/decks/{slug}/blocks/review")
def review_blocks(slug: str, body: dict[str, Any] = Body(default={})):
    return service.review_suggestions(slug, accept=body.get("accept"), dismiss_rest=bool(body.get("dismiss_rest")))


@app.post("/api/decks/{slug}/cards")
def add_cards(slug: str, body: dict[str, Any] = Body(...)):
    return service.add_cards(slug, body["names"], board=body.get("board", "mainboard"), reason=body.get("reason", ""))


@app.post("/api/decks/{slug}/cards/remove")
def remove_cards(slug: str, body: dict[str, Any] = Body(...)):
    return service.remove_cards(slug, body["names"], board=body.get("board", "mainboard"), reason=body.get("reason", ""))


@app.post("/api/decks/{slug}/cards/move")
def move_cards(slug: str, body: dict[str, Any] = Body(...)):
    return service.move_cards(slug, body["names"], src=body.get("src", "maybeboard"), dst=body.get("dst", "mainboard"),
                              reason=body.get("reason", ""))


@app.put("/api/decks/{slug}/cards/qty")
def set_qty(slug: str, body: dict[str, Any] = Body(...)):
    return service.set_quantity(slug, body["name"], int(body["qty"]), board=body.get("board", "mainboard"),
                                reason=body.get("reason", ""))


@app.get("/api/decks/{slug}/analyze")
def analyze(slug: str, role_cards: bool = True):
    return service.analyze(slug, role_cards=role_cards)


@app.get("/api/decks/{slug}/history")
def history(slug: str, n: int = 50):
    return {"history": service.history(slug, n=n)}


@app.get("/api/decks/{slug}/publish")
def publish(slug: str):
    plan = service.publish_plan(slug)
    plan["diff"] = service.diff(slug)
    return plan


@app.post("/api/decks/{slug}/mark-synced")
def mark_synced(slug: str):
    return service.mark_synced(slug)


@app.post("/api/decks/{slug}/link")
def link(slug: str, body: dict[str, Any] = Body(...)):
    return service.link_source(slug, body["url"])


# ---------------- recommendations / EDHREC ----------------

@app.post("/api/recommend")
def recommend(body: dict[str, Any] = Body(...)):
    return service.recommend_cards(
        deck=body.get("deck"), commanders=body.get("commanders"), colors=body.get("colors"),
        themes=body.get("themes"), queries=body.get("queries"), roles=body.get("roles"), types=body.get("types"),
        text=body.get("text"), max_usd=body.get("max_usd"), no_game_changers=bool(body.get("no_game_changers")),
        new_only=bool(body.get("new_only")), since=body.get("since"), include_lands=body.get("include_lands", True),
        budget_page=body.get("budget_page"), limit=int(body.get("limit", 40)), with_text=True,
    )


@app.get("/api/commanders")
def find_commanders(text: str | None = None, colors: str | None = None, theme: str | None = None, limit: int = 25):
    return service.find_commanders(text=text, colors=colors, theme=theme, limit=limit)


@app.get("/api/edhrec/commander")
def edhrec_commander(names: str, theme: str | None = None, budget: str | None = None, per_list: int = 15):
    return service.edhrec_commander(_list(names) or names, theme=theme, budget=budget, per_list=per_list)


@app.get("/api/edhrec/themes")
def edhrec_themes(limit: int = 500):
    return {"themes": service.edhrec_themes(limit)}


@app.get("/api/edhrec/combos")
def edhrec_combos(names: str, limit: int = 20):
    return {"combos": service.edhrec_combos(_list(names) or names, limit=limit)}


# ---------------- agent ----------------

@app.get("/api/config")
def get_config():
    return {**config.paths(), "agent": agent.status()}


@app.post("/api/agent/sessions")
def agent_session(body: dict[str, Any] = Body(default={})):
    st = agent.status()
    if not st["available"]:
        raise HTTPException(503, st.get("reason", "agent unavailable"))
    s = agent.new_session(body.get("deck"))
    return {"id": s.id, "deck": s.deck, "model": config.AGENT_MODEL}


@app.post("/api/agent/sessions/{sid}/messages")
def agent_message(sid: str, body: dict[str, Any] = Body(...)):
    agent.get(sid)  # 404 early
    text = (body.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "empty message")

    model = body.get("model") or None

    def gen():
        for ev in agent.chat(sid, text, model=model):
            yield f"data: {json.dumps(ev, ensure_ascii=False, default=str)}\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------------- UI ----------------

if STATIC.exists():
    app.mount("/assets", StaticFiles(directory=STATIC / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        f = STATIC / path
        if path and f.is_file():
            return FileResponse(f)
        return FileResponse(STATIC / "index.html")
else:  # pragma: no cover
    @app.get("/", include_in_schema=False)
    def no_ui():
        raise HTTPException(503, "UI not built. Run `cd web && npm install && npm run build`, or use `npm run dev`.")


def main(argv: list[str] | None = None) -> None:
    import uvicorn

    p = argparse.ArgumentParser(prog="dh-web", description="deck-helper web app (local)")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8787)
    p.add_argument("--no-browser", action="store_true")
    p.add_argument("--reload", action="store_true", help="auto-reload the Python server (dev)")
    a = p.parse_args(argv)
    url = f"http://{a.host}:{a.port}/"
    if not a.no_browser and STATIC.exists():
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    print(f"deck-helper web: {url}  (API docs at {url}api/docs)")
    uvicorn.run("deckhelper.web.app:app", host=a.host, port=a.port, reload=a.reload, log_level="warning")


if __name__ == "__main__":
    main()
