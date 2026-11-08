"""Offline tests for Commander Spellbook combo detection (HTTP is stubbed with real-shaped responses)."""

import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DECKHELPER_DECKS_DIR", tempfile.mkdtemp())

from deckhelper import service, spellbook  # noqa: E402


def card(name, zones=("B",)):
    return {"card": {"name": name, "imageUriFrontNormal": f"https://img/{name}.jpg"}, "zoneLocations": list(zones),
            "mustBeCommander": False, "battlefieldCardState": "", "quantity": 1}


def variant(vid, names, produces, popularity=10, desc="Step one.\nStep two {C}{C}."):
    return {"id": vid, "uses": [card(n) for n in names], "requires": [], "produces": [{"feature": {"name": p}} for p in produces],
            "easyPrerequisites": "All permanents on the battlefield.", "notablePrerequisites": "", "description": desc,
            "manaNeeded": "{2}", "manaValueNeeded": 2, "identity": "U", "popularity": popularity, "bracketTag": "S"}


FIND = {"results": {
    "identity": "UBR",
    "included": [variant("1-2-3", ["Lithoform Engine", "Tezzeret the Seeker", "Thran Dynamo"], ["Infinite colorless mana"]),
                 variant("4-5", ["Dramatic Reversal", "Isochron Scepter"], ["Infinite colorless mana", "Infinite storm count"])],
    "almostIncluded": [variant("9-1", ["Hullbreaker Horror", "Sol Ring"], ["Infinite colorless mana"], popularity=500),
                       variant("9-2", ["Cybermen Squadron", "Blightsteel Colossus"], ["Each opponent loses the game"], popularity=50),
                       variant("9-3", ["The One Ring", "Master Transmuter"], ["Lock"], popularity=900)],
    "almostIncludedByAddingColors": [variant("x", ["A", "B"], ["Infinite mana"])],
}}
ESTIMATE = {"bracketTag": "S", "cards": [
    {"card": {"name": "Sol Ring"}, "quantity": 1, "banned": False, "gameChanger": False, "massLandDenial": False, "extraTurn": False},
    {"card": {"name": "The One Ring"}, "quantity": 1, "banned": False, "gameChanger": True, "massLandDenial": False, "extraTurn": False}],
    "combos": [{"combo": {"id": "4-5"}, "definitelyTwoCard": True, "arguablyTwoCard": True, "speed": 3, "relevant": True,
                "lock": False, "extraTurn": False, "massLandDenial": False, "skipTurns": False,
                "controlAllOpponents": False, "controlSomeOpponents": False}]}


def fake_post(method, url, body=None, ttl=0, **kw):
    assert method == "POST"
    return FIND if "find-my-combos" in url else ESTIMATE


class TestCombos(unittest.TestCase):
    def setUp(self):
        self.p1 = mock.patch("deckhelper.spellbook.request_json", side_effect=fake_post)
        self.p2 = mock.patch("deckhelper.service.scryfall.collection",
                             side_effect=lambda names: ({n: {"name": n} for n in names}, []))
        self.p1.start(); self.p2.start()
        service.import_text(
            "Commander\n1 Tezzeret the Seeker\n\nDeck\n1 Lithoform Engine\n1 Thran Dynamo\n1 Dramatic Reversal\n"
            "1 Isochron Scepter\n1 Sol Ring\n1 Cybermen Squadron\n1 Master Transmuter\n\nMaybeboard\n1 Blightsteel Colossus\n",
            "Combo Test", force=True)

    def tearDown(self):
        self.p1.stop(); self.p2.stop()

    def test_request_body(self):
        body = spellbook._body(["Tezzeret the Seeker"], {"Sol Ring": 1, "Island": 10})
        self.assertEqual(body["commanders"], [{"card": "Tezzeret the Seeker"}])
        self.assertIn({"card": "Island", "quantity": 10}, body["main"])

    def test_combos(self):
        r = service.combos("combo-test")
        self.assertEqual(r["bracket_estimate"]["label"], "Spicy")
        self.assertEqual(r["bracket_estimate"]["game_changers"], ["The One Ring"])
        # two-card combo sorts first and carries its flags
        first = r["included"][0]
        self.assertEqual([c["name"] for c in first["cards"]], ["Dramatic Reversal", "Isochron Scepter"])
        self.assertTrue(first["flags"]["two_card"])
        self.assertEqual(first["missing"], [])
        self.assertEqual(first["url"], "https://commanderspellbook.com/combo/4-5/")
        self.assertEqual(first["steps"], ["Step one.", "Step two {C}{C}."])
        self.assertEqual(first["cards"][0]["zones"], ["battlefield"])
        # Blightsteel is on the maybeboard: promoting it completes a game-winning combo
        mb = r["maybeboard_completes"]
        self.assertEqual([c["missing"] for c in mb], [["Blightsteel Colossus"]])
        self.assertTrue(mb[0]["wins"])
        # the rest of the near-misses, most popular first, without the maybeboard one
        self.assertEqual([c["missing"] for c in r["almost"]], [["The One Ring"], ["Hullbreaker Horror"]])
        self.assertEqual(r["almost_total"], 3)
        self.assertEqual(r["almost_other_colors"], 1)
        self.assertEqual(r["source"]["name"], "Commander Spellbook")


if __name__ == "__main__":
    unittest.main()
