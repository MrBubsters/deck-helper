"""In-app agent: a Claude tool loop over the same tools the MCP server exposes.

The browser opens a session for a deck, sends messages, and receives a stream of
events (Server-Sent Events) while Claude thinks, calls deck-helper tools and answers.
Conversation history is kept server-side (in memory) so thinking/tool blocks are
replayed unchanged; the browser only ever sees rendered events.

Credentials resolve through the Anthropic SDK: ANTHROPIC_API_KEY (env or .env), or an
`ant auth login` profile. The default model (Sonnet 5.5) and effort come from DECKHELPER_MODEL /
DECKHELPER_EFFORT; the user can switch models per message in the panel (config.AGENT_MODELS).
"""

from __future__ import annotations

import datetime as dt
import json
import threading
import uuid
from collections import OrderedDict
from typing import Any, Callable, Iterator

from .. import config, service
from ..http import HttpError

try:
    import anthropic
except ImportError:  # pragma: no cover
    anthropic = None  # type: ignore

MUTATING = {"add_cards", "remove_cards", "move_cards", "set_commanders", "set_notes", "create_deck",
            "import_deck_text", "import_deck_url", "mark_synced", "link_source",
            "set_blocks", "edit_block", "delete_block"}
MAX_RESULT_CHARS = 40_000
MAX_TOOL_ROUNDS = 25
MAX_SESSIONS = 50

SYSTEM = """You are the deck-helper agent, working inside a Commander (EDH) deck editor the user has open in
their browser. You have the same tools an agent gets through deck-helper's MCP server.

How to work:
- The user is looking at one deck; its slug is given below. Use that deck unless they name another.
- Read the deck (get_deck) and its notes (the plan) before proposing changes. Read oracle text (card_lookup)
  before recommending a card; recommend_cards' score is a ranking aid, not a decision.
- Commander decks are exactly 100 cards including commanders. Pair every add with a cut when the deck is full.
- Add suggestions to the maybeboard unless the user asks you to change the mainboard. Always pass a short
  `reason` with add/remove/move: the history is the user's audit trail.
- Keep replies short and concrete. Name cards precisely. Use plain prose or short lists; the UI shows your
  tool calls separately, so do not narrate them. Do not write tables.
- Prices come from Scryfall (USD). Game Changers (GC) matter for bracket discussions.

Combos: find_combos reports combos already in the deck (Commander Spellbook data) and ones a card away.
When the user worries about power level, check it and call out two-card combos, locks and game-winning combos
plainly, naming the pieces; suggest which piece to cut if they want the deck tamer.

Blocks: the user organizes decks into "blocks", overlapping groups of cards that each achieve one specific
goal feeding the overall strategy (like Moxfield tags). When asked to suggest blocks:
- Read the plan (notes), the commander and every card first (deck_oracle), and the existing blocks (get_blocks).
- Name blocks by the goal, not the card type ("Treasure engine", "Sac outlets", "Artifact recursion",
  "Protect Mishra"), plus the usual support blocks (Ramp, Card advantage, Removal, Wipes, Win cons) when they apply.
- Most cards should land in 2-3 blocks; every card should be in at least one. Aim for roughly 6-12 blocks.
- Give each block a one-sentence purpose that says how it feeds the strategy.
- Save them in one set_blocks call (they are saved as suggestions the user reviews), then reply with a short
  overview: each block with its count, the cards doing the most double duty, and thin blocks worth shoring up.
- Keep the user's existing accepted blocks; extend or refine them with edit_block only when asked.
"""


def _tools() -> tuple[list[dict], dict[str, Callable[..., Any]]]:
    """Anthropic tool definitions + callables, derived from the MCP server's registry so they never drift."""
    from .. import mcp_server

    defs: list[dict] = []
    fns: dict[str, Callable[..., Any]] = {}
    for t in mcp_server.server._tool_manager.list_tools():
        schema = dict(t.parameters)
        schema.pop("title", None)
        defs.append({"name": t.name, "description": t.description or "", "input_schema": schema})
        fns[t.name] = t.fn
    return defs, fns


class Session:
    def __init__(self, deck: str | None):
        self.id = uuid.uuid4().hex[:12]
        self.deck = deck
        self.messages: list[dict] = []
        self.lock = threading.Lock()
        self.created = dt.datetime.now().isoformat(timespec="seconds")


class Agent:
    def __init__(self) -> None:
        self.sessions: "OrderedDict[str, Session]" = OrderedDict()
        self._client = None
        self._status: dict | None = None
        self._tools: list[dict] | None = None
        self._fns: dict[str, Callable[..., Any]] = {}

    # ---------- availability ----------
    def status(self) -> dict:
        """Is the agent usable? Verified once per process with a free `models.retrieve` call."""
        if anthropic is None:
            return {"available": False, "reason": "The 'anthropic' package is not installed (pip install 'deck-helper[web]')."}
        if self._status is not None and self._status.get("available"):
            return self._status
        hint = ("Set ANTHROPIC_API_KEY in your environment or in " + str(config.CONFIG_DIR / ".env")
                + ", or run `ant auth login`, then restart dh-web.")
        try:
            # The client constructs lazily; only a request proves that credentials resolve.
            self.client().with_options(timeout=10.0, max_retries=0).models.retrieve(config.AGENT_MODEL)
            self._status = {"available": True, "model": config.AGENT_MODEL, "effort": config.AGENT_EFFORT,
                            "models": config.AGENT_MODELS}
        except anthropic.AuthenticationError:
            self._status = {"available": False, "model": config.AGENT_MODEL,
                            "reason": "No valid Claude API credentials were found.", "hint": hint}
        except anthropic.NotFoundError:
            self._status = {"available": False, "model": config.AGENT_MODEL,
                            "reason": f"Model '{config.AGENT_MODEL}' was not found. Check DECKHELPER_MODEL."}
        except anthropic.APIConnectionError:
            # Offline: don't block the UI; the chat call will report the real error.
            return {"available": True, "model": config.AGENT_MODEL, "effort": config.AGENT_EFFORT,
                    "models": config.AGENT_MODELS, "warning": "Could not reach the Claude API to verify credentials."}
        except Exception as e:  # noqa: BLE001 - e.g. the SDK raising on missing credentials at construction
            self._status = {"available": False, "model": config.AGENT_MODEL, "reason": str(e)[:300], "hint": hint}
        return self._status

    def client(self):
        if self._client is None:
            self._client = anthropic.Anthropic()
        return self._client

    def tools(self) -> list[dict]:
        if self._tools is None:
            self._tools, self._fns = _tools()
        return self._tools

    # ---------- sessions ----------
    def new_session(self, deck: str | None) -> Session:
        s = Session(deck)
        self.sessions[s.id] = s
        while len(self.sessions) > MAX_SESSIONS:
            self.sessions.popitem(last=False)
        return s

    def get(self, sid: str) -> Session:
        if sid not in self.sessions:
            raise service.NotFound(f"No agent session {sid}")
        return self.sessions[sid]

    # ---------- the loop ----------
    def _system(self, s: Session) -> list[dict]:
        ctx = f"Today is {dt.date.today().isoformat()}."
        if s.deck:
            try:
                d = service.get_deck(s.deck, history=0)
                ctx += (f"\nThe user is viewing deck slug '{d['slug']}': \"{d['name']}\", commanders "
                        f"{d['commanders'] or 'none'}, {d['card_count']} cards. Notes: {d['notes'] or '(none)'}")
            except service.NotFound:
                ctx += f"\nThe user is viewing deck slug '{s.deck}'."
        return [
            {"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}},
            {"type": "text", "text": ctx},
        ]

    def _run_tool(self, name: str, args: Any) -> tuple[str, bool]:
        fn = self._fns.get(name)
        if fn is None:
            return f"unknown tool {name}", True
        if not isinstance(args, dict):
            return json.dumps({"INVALID_JSON": json.dumps(args)}), True
        try:
            out = fn(**args)
        except TypeError as e:  # bad/missing argument names
            return f"invalid arguments: {e}", True
        except HttpError as e:
            return f"upstream HTTP {e.status} for {e.url}", True
        except Exception as e:  # noqa: BLE001 - surface anything else to the model, keep the loop alive
            return f"error: {type(e).__name__}: {e}", True
        text = out if isinstance(out, str) else json.dumps(out, ensure_ascii=False, default=str)
        if len(text) > MAX_RESULT_CHARS:
            text = text[:MAX_RESULT_CHARS] + f"\n...[truncated {len(text) - MAX_RESULT_CHARS} chars; ask for less, e.g. with_text=false or a smaller limit]"
        is_error = isinstance(out, dict) and "error" in out and len(out) <= 3
        return text, is_error

    @staticmethod
    def _model_params(model: str) -> dict:
        spec = next((m for m in config.AGENT_MODELS if m["id"] == model), None)
        if spec is None:
            raise service.BadRequest(f"Unknown model '{model}'")
        params: dict = {"model": model}
        if spec["fallbacks"]:
            params.update(betas=["server-side-fallback-2026-07-01"], fallbacks="default")
        return params

    def chat(self, sid: str, text: str, model: str | None = None) -> Iterator[dict]:
        """Yield event dicts: thinking, text, tool_use, tool_result, deck_changed, done, error."""
        s = self.get(sid)
        if not s.lock.acquire(blocking=False):
            yield {"type": "error", "message": "The agent is still working on the previous message."}
            return
        try:
            client = self.client()
            tools = self.tools()
            try:
                mp = self._model_params(model or config.AGENT_MODEL)
            except service.BadRequest as e:
                yield {"type": "error", "message": str(e)}
                return
            # Switching models mid-chat is fine: the API drops (unbilled) thinking blocks the new model can't read.
            s.messages.append({"role": "user", "content": text})
            usage = {"input": 0, "output": 0, "cache_read": 0}
            for _round in range(MAX_TOOL_ROUNDS):
                try:
                    with client.beta.messages.stream(
                        **mp,
                        max_tokens=16000,
                        system=self._system(s),
                        tools=tools,
                        messages=s.messages,
                        thinking={"type": "adaptive", "display": "summarized"},
                        output_config={"effort": config.AGENT_EFFORT},
                    ) as stream:
                        for ev in stream:
                            if ev.type == "content_block_delta":
                                if ev.delta.type == "text_delta":
                                    yield {"type": "text", "text": ev.delta.text}
                                elif ev.delta.type == "thinking_delta" and ev.delta.thinking:
                                    yield {"type": "thinking", "text": ev.delta.thinking}
                            elif ev.type == "content_block_start" and ev.content_block.type == "tool_use":
                                yield {"type": "tool_start", "name": ev.content_block.name}
                        response = stream.get_final_message()
                except anthropic.RateLimitError as e:
                    yield {"type": "error", "message": f"Rate limited by the API ({e.message}). Try again shortly."}
                    s.messages.pop()
                    return
                except anthropic.APIStatusError as e:
                    yield {"type": "error", "message": f"API error {e.status_code}: {e.message}"}
                    s.messages.pop()
                    return
                except anthropic.APIConnectionError:
                    yield {"type": "error", "message": "Could not reach the Claude API (network)."}
                    s.messages.pop()
                    return

                u = response.usage
                usage["input"] += u.input_tokens
                usage["output"] += u.output_tokens
                usage["cache_read"] += getattr(u, "cache_read_input_tokens", 0) or 0
                s.messages.append({"role": "assistant", "content": [b.to_dict() for b in response.content]})

                if response.stop_reason == "pause_turn":
                    continue
                tool_uses = [b for b in response.content if b.type == "tool_use"]
                if response.stop_reason == "refusal":
                    yield {"type": "error", "message": "The model declined this request."}
                    break
                if not tool_uses:
                    break
                if response.stop_reason == "max_tokens":
                    yield {"type": "error", "message": "Response was cut off (max_tokens); the tool call was not run."}
                    break

                results = []
                changed = False
                for b in tool_uses:
                    yield {"type": "tool_use", "id": b.id, "name": b.name, "input": b.input}
                    content, is_error = self._run_tool(b.name, b.input)
                    results.append({"type": "tool_result", "tool_use_id": b.id, "content": content, "is_error": is_error})
                    yield {"type": "tool_result", "id": b.id, "name": b.name, "ok": not is_error,
                           "preview": content[:600]}
                    if b.name in MUTATING and not is_error:
                        changed = True
                s.messages.append({"role": "user", "content": results})
                if changed:
                    yield {"type": "deck_changed"}
            yield {"type": "done", "usage": usage, "model": response.model}
        finally:
            s.lock.release()


agent = Agent()
