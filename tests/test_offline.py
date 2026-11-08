"""Offline tests (no network). Run: python3 -m unittest discover tests"""

import os
import tempfile
import unittest

os.environ["DECKHELPER_DECKS_DIR"] = tempfile.mkdtemp()

from deckhelper import analysis, edhrec, moxfield  # noqa: E402
from deckhelper.deck import Deck, diff_boards  # noqa: E402

SAMPLE = """Commander
1 Krenko, Mob Boss (DDN) 52

Deck
1 Sol Ring (C21) 263 *F*
1x Goblin Warchief
12 Mountain
// comment

Sideboard:
1 Pyroblast

MAYBEBOARD
1 Goblin Lackey
"""


class TestDeck(unittest.TestCase):
    def test_parse(self):
        d = Deck.from_text(SAMPLE, "Test")
        self.assertEqual(d.commanders, ["Krenko, Mob Boss"])
        self.assertEqual(d.boards["mainboard"], {"Sol Ring": 1, "Goblin Warchief": 1, "Mountain": 12})
        self.assertEqual(d.boards["sideboard"], {"Pyroblast": 1})
        self.assertEqual(d.boards["maybeboard"], {"Goblin Lackey": 1})
        self.assertEqual(d.count(), 15)

    def test_roundtrip_and_persist(self):
        d = Deck.from_text(SAMPLE, "Round Trip")
        d2 = Deck.from_text(d.to_text(), "Round Trip")
        self.assertEqual(d.boards, d2.boards)
        d.save()
        self.assertEqual(Deck.load("round-trip").boards, d.boards)
        self.assertEqual(Deck.load("round").name, "Round Trip")  # partial slug

    def test_edit_and_diff(self):
        d = Deck.from_text(SAMPLE, "Diff")
        moxfield.mark_synced(d)
        d.remove(["sol ring"])
        d.add(["Skullclamp"])
        d.move(["Goblin Lackey"], "maybeboard", "mainboard")
        local = {"commanders": {c: 1 for c in d.commanders}, **d.boards}
        diff = diff_boards(d.remote, local)
        self.assertEqual(diff["mainboard"]["add"], {"Skullclamp": 1, "Goblin Lackey": 1})
        self.assertEqual(diff["mainboard"]["remove"], {"Sol Ring": 1})
        self.assertEqual(diff["maybeboard"]["remove"], {"Goblin Lackey": 1})
        self.assertEqual([h["action"] for h in d.history], ["sync", "remove", "add", "move"])


class TestHelpers(unittest.TestCase):
    def test_edhrec_slug(self):
        self.assertEqual(edhrec.slugify("Krenko, Mob Boss"), "krenko-mob-boss")
        self.assertEqual(edhrec.slugify("Atraxa, Praetors' Voice"), "atraxa-praetors-voice")
        self.assertEqual(edhrec.slugify("Lim-Dûl the Necromancer"), "lim-dul-the-necromancer")
        self.assertEqual(edhrec.COLOR_SLUGS[edhrec.color_key("RB")], "rakdos")

    def test_moxfield_id(self):
        self.assertEqual(moxfield.public_id("https://moxfield.com/decks/abc-DEF_1?x=1"), "abc-DEF_1")

    def test_roles(self):
        self.assertIn("ramp", analysis.roles({"type_line": "Artifact", "oracle_text": "{T}: Add {C}{C}."}))
        self.assertIn("removal", analysis.roles({"type_line": "Instant", "oracle_text": "Destroy target creature."}))
        self.assertEqual(analysis.roles({"type_line": "Land", "oracle_text": "{T}: Add {R}."}), ["land"])


class TestCacheThreads(unittest.TestCase):
    """The web server handles requests on a thread pool; the shared cache must work from any thread."""

    def test_concurrent_access(self):
        import threading
        from deckhelper import config
        from deckhelper.http import Cache

        old = config.CACHE_DIR
        config.CACHE_DIR = __import__("pathlib").Path(tempfile.mkdtemp())
        try:
            c = Cache()
            c.put("k0", {"v": 0})
            errors = []

            def worker(i):
                try:
                    for j in range(20):
                        c.put(f"k{i}-{j}", {"v": j})
                        self.assertEqual(c.get("k0", 3600), {"v": 0})
                except Exception as e:  # noqa: BLE001
                    errors.append(e)

            threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
            [t.start() for t in threads]
            [t.join() for t in threads]
            self.assertEqual(errors, [])
            self.assertEqual(c.get("k7-19", 3600), {"v": 19})
        finally:
            config.CACHE_DIR = old


if __name__ == "__main__":
    unittest.main()
