"""Offline tests for the service layer and the Archidekt adapter (Scryfall/Archidekt calls are stubbed)."""

import os
import tempfile
import unittest
from unittest import mock

os.environ["DECKHELPER_DECKS_DIR"] = tempfile.mkdtemp()

from deckhelper import archidekt, service  # noqa: E402

ARCHIDEKT_DECK = {
    "id": 1, "name": "Fun With Fungus", "deckFormat": 3, "updatedAt": "2018-03-12T05:12:58Z",
    "owner": {"username": "gategeek42"},
    "categories": [
        {"name": "Commander", "isPremier": True, "includedInDeck": True},
        {"name": "Maybeboard", "isPremier": False, "includedInDeck": False},
        {"name": "Sideboard", "isPremier": False, "includedInDeck": True},
    ],
    "cards": [
        {"quantity": 1, "categories": ["Commander"], "card": {"oracleCard": {"name": "Thelon of Havenwood"}}},
        {"quantity": 1, "categories": None, "card": {"oracleCard": {"name": "Sol Ring"}}},
        {"quantity": 10, "categories": ["Land"], "card": {"oracleCard": {"name": "Forest"}}},
        {"quantity": 1, "categories": ["Maybeboard"], "card": {"oracleCard": {"name": "Fungal Sprouting"}}},
        {"quantity": 1, "categories": ["Sideboard"], "card": {"oracleCard": {"name": "Naturalize"}}},
    ],
}


def fake_collection(names):
    names = list(names)
    found = {n: {"name": n.title() if n.islower() else n, "color_identity": [], "commander_legal": True}
             for n in names if n.lower() != "not a card"}
    return found, [n for n in names if n not in found]


class TestArchidekt(unittest.TestCase):
    def test_deck_id(self):
        self.assertEqual(archidekt.deck_id("https://archidekt.com/decks/123456/my_deck"), "123456")
        self.assertEqual(archidekt.deck_id("https://archidekt.com/api/decks/77/"), "77")
        self.assertEqual(archidekt.deck_id("42"), "42")

    def test_mapping(self):
        with mock.patch("deckhelper.archidekt.get_json", return_value=ARCHIDEKT_DECK):
            d = archidekt.fetch_deck("https://archidekt.com/decks/1/fun")
        self.assertEqual(d["commanders"], ["Thelon of Havenwood"])
        self.assertEqual(d["boards"]["mainboard"], {"Sol Ring": 1, "Forest": 10})
        self.assertEqual(d["boards"]["maybeboard"], {"Fungal Sprouting": 1})
        self.assertEqual(d["boards"]["sideboard"], {"Naturalize": 1})
        self.assertEqual(d["format"], "commander")

    def test_import_url(self):
        with mock.patch("deckhelper.archidekt.get_json", return_value=ARCHIDEKT_DECK):
            res = service.import_url("https://archidekt.com/decks/1/fun", slug="fungus", force=True)
        self.assertEqual(res["cards"], 12)
        deck = service.get_deck("fungus")
        self.assertEqual(deck["sources"], {"archidekt": "https://archidekt.com/decks/1"})
        self.assertEqual(service.diff("fungus"), {})


class TestService(unittest.TestCase):
    def setUp(self):
        self.patcher = mock.patch("deckhelper.service.scryfall.collection", side_effect=fake_collection)
        self.patcher.start()
        service.create_deck("Svc Test", commanders=["Krenko, Mob Boss"], notes="goblins go wide", force=True)

    def tearDown(self):
        self.patcher.stop()

    def test_add_remove_move(self):
        r = service.add_cards("svc-test", ["Skullclamp", "Not a card"], reason="draw")
        self.assertEqual(r["added"], ["Skullclamp"])
        self.assertEqual(r["not_found"], ["Not a card"])
        self.assertEqual(r["count"], 2)
        service.add_cards("svc-test", ["Goblin Lackey"], board="maybeboard", reason="maybe")
        service.move_cards("svc-test", ["Goblin Lackey"], reason="promote")
        d = service.get_deck("svc-test")
        self.assertEqual(d["boards"]["mainboard"], {"Goblin Lackey": 1, "Skullclamp": 1})
        self.assertEqual(d["boards"]["maybeboard"], {})
        r = service.remove_cards("svc-test", ["skullclamp"], reason="cut")
        self.assertEqual(r["removed"], ["Skullclamp"])
        self.assertEqual([h["action"] for h in service.history("svc-test")],
                         ["create", "add", "add", "move", "remove"])

    def test_set_quantity(self):
        service.set_quantity("svc-test", "Mountain", 3, reason="lands")
        self.assertEqual(service.get_deck("svc-test")["boards"]["mainboard"], {"Mountain": 3})
        service.set_quantity("svc-test", "Mountain", 1)
        self.assertEqual(service.get_deck("svc-test")["boards"]["mainboard"], {"Mountain": 1})
        service.set_quantity("svc-test", "Mountain", 0)
        self.assertEqual(service.get_deck("svc-test")["boards"]["mainboard"], {})

    def test_set_commanders_moves_cards(self):
        # Imported with the commander in the 99 (no Commander section).
        service.import_text("1 Krenko, Mob Boss\n1 Sol Ring\n1 Goblin Chieftain\n", "Cmdr Fix", force=True)
        self.assertEqual(service.get_deck("cmdr-fix")["card_count"], 3)
        service.set_commanders("cmdr-fix", ["Krenko, Mob Boss"])
        d = service.get_deck("cmdr-fix")
        self.assertEqual(d["commanders"], ["Krenko, Mob Boss"])
        self.assertNotIn("Krenko, Mob Boss", d["boards"]["mainboard"])
        self.assertEqual(d["card_count"], 3)  # same total, just moved
        # Replacing the commander returns the old one to the 99.
        service.set_commanders("cmdr-fix", ["Goblin Chieftain"])
        d = service.get_deck("cmdr-fix")
        self.assertIn("Krenko, Mob Boss", d["boards"]["mainboard"])
        self.assertNotIn("Goblin Chieftain", d["boards"]["mainboard"])
        # Clearing commanders puts it back too.
        service.set_commanders("cmdr-fix", [])
        self.assertEqual(service.get_deck("cmdr-fix")["boards"]["mainboard"],
                         {"Krenko, Mob Boss": 1, "Sol Ring": 1, "Goblin Chieftain": 1})

    def test_blocks(self):
        service.import_text(
            "Commander\n1 Krenko, Mob Boss #Engine\n\nDeck\n1 Skullclamp #Draw #Sac\n1 Goblin Bombardment #Sac\n1 Sol Ring\n",
            "Blk", force=True)
        b = service.get_blocks("blk")
        self.assertEqual({x["name"]: x["cards"] for x in b["blocks"]},
                         {"Engine": ["Krenko, Mob Boss"], "Draw": ["Skullclamp"], "Sac": ["Skullclamp", "Goblin Bombardment"]})
        self.assertEqual(b["untagged"], ["Sol Ring"])
        # Agent suggestions: overlapping, case-insensitive names, unknown cards reported, accepted names protected.
        r = service.set_blocks("blk", [
            {"name": "Ramp", "purpose": "cast Krenko early", "cards": ["sol ring", "Not In Deck"]},
            {"name": "Go wide", "purpose": "make goblins", "cards": ["Krenko, Mob Boss", "Skullclamp"]},
            {"name": "sac", "purpose": "should conflict", "cards": ["Sol Ring"]},
        ])
        self.assertEqual(r["written"], ["Ramp", "Go wide"])
        self.assertEqual(r["conflicts"], ["sac"])
        self.assertEqual(r["not_in_deck"], {"Ramp": ["Not In Deck"]})
        self.assertEqual(r["untagged"], [])
        # A second suggestion run replaces the first suggestions only.
        service.set_blocks("blk", [{"name": "Burn", "purpose": "x", "cards": ["Goblin Bombardment"]}])
        names = [x["name"] for x in service.get_blocks("blk")["blocks"]]
        self.assertEqual(names, ["Engine", "Draw", "Sac", "Burn"])
        service.review_suggestions("blk")
        self.assertFalse(any(x["suggested"] for x in service.get_blocks("blk")["blocks"]))
        service.edit_block("blk", "Burn", rename="Damage", add=["Sol Ring"], remove=["goblin bombardment"])
        self.assertEqual(service.get_blocks("blk")["blocks"][-1]["cards"], ["Sol Ring"])
        # Removing a card from the deck hides it from blocks; export carries accepted tags.
        service.remove_cards("blk", ["Skullclamp"])
        self.assertEqual(service.get_blocks("blk")["card_blocks"].get("Skullclamp"), None)
        self.assertIn("1 Goblin Bombardment #Sac", service.deck_text("blk", tags=True))
        service.delete_block("blk", "Damage")
        self.assertNotIn("Damage", [x["name"] for x in service.get_blocks("blk")["blocks"]])

    def test_errors(self):
        with self.assertRaises(service.NotFound):
            service.get_deck("no-such-deck")
        with self.assertRaises(service.BadRequest):
            service.add_cards("svc-test", ["Sol Ring"], board="commandzone")
        with self.assertRaises(service.BadRequest):
            service.create_deck("Svc Test")  # exists

    def test_import_text_and_publish(self):
        res = service.import_text("Commander\n1 Krenko, Mob Boss\n\nDeck\n2 Mountain\n", "Txt",
                                  source_url="https://moxfield.com/decks/abc123", force=True)
        self.assertEqual(res["cards"], 3)
        self.assertEqual(service.get_deck("txt")["sources"]["moxfield"], "https://moxfield.com/decks/abc123")
        service.add_cards("txt", ["Skullclamp"], reason="x")
        plan = service.publish_plan("txt")
        self.assertEqual(plan["changes_since_last_pull"], {"mainboard": {"add": {"Skullclamp": 1}, "remove": {}}})
        self.assertIn("1 Skullclamp", plan["bulk_edit_text"])
        service.mark_synced("txt")
        self.assertEqual(service.diff("txt"), {})


if __name__ == "__main__":
    unittest.main()
