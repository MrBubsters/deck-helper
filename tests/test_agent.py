"""Offline test of the in-app agent loop with a fake Anthropic client (no network, no API key)."""

import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

os.environ["DECKHELPER_DECKS_DIR"] = tempfile.mkdtemp()

from deckhelper import service  # noqa: E402

try:
    import mcp  # noqa: F401
    from deckhelper.web import agent as agent_mod  # noqa: E402
except (ImportError, SystemExit):  # mcp/fastapi/anthropic missing: skip the module
    agent_mod = None


def block(**kw):
    b = SimpleNamespace(**kw)
    b.to_dict = lambda: dict(kw)
    return b


class FakeStream:
    """Mimics `with client.beta.messages.stream(...) as s: for ev in s: ...; s.get_final_message()`."""

    def __init__(self, final):
        self.final = final

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        for b in self.final.content:
            if b.type == "text":
                yield SimpleNamespace(type="content_block_delta", delta=SimpleNamespace(type="text_delta", text=b.text))
            elif b.type == "tool_use":
                yield SimpleNamespace(type="content_block_start", content_block=SimpleNamespace(type="tool_use", name=b.name))

    def get_final_message(self):
        return self.final


class FakeClient:
    """First call asks for a tool; second call answers."""

    def __init__(self):
        self.calls = []
        self.beta = SimpleNamespace(messages=SimpleNamespace(stream=self.stream))

    def stream(self, **kw):
        self.calls.append(kw)
        usage = SimpleNamespace(input_tokens=10, output_tokens=5, cache_read_input_tokens=0)
        if len(self.calls) == 1:
            final = SimpleNamespace(stop_reason="tool_use", model="fake", usage=usage, content=[
                block(type="tool_use", id="tu1", name="add_cards",
                      input={"deck": "agent-test", "names": ["Skullclamp"], "board": "maybeboard", "reason": "draw"}),
            ])
        else:
            final = SimpleNamespace(stop_reason="end_turn", model="fake", usage=usage, content=[
                block(type="text", text="Added Skullclamp to the maybeboard."),
            ])
        return FakeStream(final)


@unittest.skipIf(agent_mod is None, "web extras not installed")
class TestAgentLoop(unittest.TestCase):
    def setUp(self):
        self.collection = mock.patch("deckhelper.service.scryfall.collection",
                                     side_effect=lambda names: ({n: {"name": n} for n in names}, []))
        self.collection.start()
        service.create_deck("Agent Test", commanders=["Krenko, Mob Boss"], notes="goblins", force=True)

    def tearDown(self):
        self.collection.stop()

    def test_tool_round_trip(self):
        ag = agent_mod.Agent()
        fake = FakeClient()
        ag._client = fake
        s = ag.new_session("agent-test")
        events = list(ag.chat(s.id, "add skullclamp to maybe"))
        types = [e["type"] for e in events]
        self.assertEqual(types, ["tool_start", "tool_use", "tool_result", "deck_changed", "text", "done"])
        self.assertTrue(events[2]["ok"])
        self.assertEqual(service.get_deck("agent-test")["boards"]["maybeboard"], {"Skullclamp": 1})
        # history: user, assistant(tool_use), user(tool_result), assistant(text)
        self.assertEqual([m["role"] for m in s.messages], ["user", "assistant", "user", "assistant"])
        self.assertEqual(s.messages[2]["content"][0]["tool_use_id"], "tu1")
        # tool schemas come from the MCP registry and the system prompt carries the deck context
        names = {t["name"] for t in fake.calls[0]["tools"]}
        self.assertIn("recommend_cards", names)
        self.assertIn("agent-test", fake.calls[0]["system"][1]["text"])

    def test_model_selection(self):
        ag = agent_mod.Agent()
        fake = FakeClient()
        ag._client = fake
        s = ag.new_session("agent-test")
        list(ag.chat(s.id, "hi"))  # default model
        self.assertEqual(fake.calls[0]["model"], "claude-sonnet-5-5")
        self.assertEqual(fake.calls[0]["fallbacks"], "default")
        fake.calls.clear()
        list(ag.chat(s.id, "again", model="claude-haiku-5-5"))  # Haiku: no server-side fallback param
        self.assertEqual(fake.calls[0]["model"], "claude-haiku-5-5")
        self.assertNotIn("fallbacks", fake.calls[0])
        self.assertNotIn("betas", fake.calls[0])
        fake.calls.clear()
        list(ag.chat(s.id, "big one", model="claude-opus-5-5"))
        self.assertEqual(fake.calls[0]["model"], "claude-opus-5-5")
        events = list(ag.chat(s.id, "x", model="gpt-nope"))
        self.assertEqual(events[0]["type"], "error")

    def test_bad_tool_args_become_error_results(self):
        ag = agent_mod.Agent()
        ag.tools()
        text, is_error = ag._run_tool("add_cards", {"deck": "agent-test", "nope": 1})
        self.assertTrue(is_error)
        self.assertIn("invalid arguments", text)
        text, is_error = ag._run_tool("get_deck", {"deck": "missing-deck"})
        self.assertTrue(is_error)
        self.assertIn("not_found", text)


if __name__ == "__main__":
    unittest.main()
