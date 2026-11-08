import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { HttpError, cache, stableStringify } from "../src/index.ts";
import * as archidekt from "../src/archidekt.ts";
import * as edhrec from "../src/edhrec.ts";
import * as moxfield from "../src/moxfield.ts";
import * as scryfall from "../src/scryfall.ts";
import * as spellbook from "../src/spellbook.ts";
import { isolate, mockFetch } from "./helpers.ts";

let restore: (() => void) | undefined;
beforeEach(() => isolate());
afterEach(() => { restore?.(); restore = undefined; });

describe("http + cache", () => {
  test("cache get/put/ttl/clear", () => {
    const c = cache();
    c.put("k", { v: 1 });
    assert.deepEqual(c.get("k", 60), { v: 1 });
    assert.equal(c.get("k", 0), undefined);
    assert.equal(c.clear("k"), 1);
    assert.equal(c.get("k", 60), undefined);
  });

  test("stable stringify sorts keys at every level", () => {
    assert.equal(stableStringify({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
  });

  test("4xx raises HttpError; GET responses are cached", async () => {
    let n = 0;
    const f = mockFetch((_m, url) => (url.includes("missing") ? { status: 404, error: { details: "nope" } } : { n: ++n }));
    restore = f.restore;
    await assert.rejects(() => scryfall.named("missing card"), (e) => e instanceof HttpError && e.status === 404);
    const { getJson } = await import("../src/http.ts");
    assert.deepEqual(await getJson("https://api.scryfall.com/x", { ttl: 60 }), { n: 1 });
    assert.deepEqual(await getJson("https://api.scryfall.com/x", { ttl: 60 }), { n: 1 }); // from cache
  });
});

const SOL_RING = {
  id: "abc", oracle_id: "o1", name: "Sol Ring", mana_cost: "{1}", cmc: 1, type_line: "Artifact",
  oracle_text: "{T}: Add {C}{C}.", colors: [], color_identity: [], legalities: { commander: "legal" }, game_changer: true,
  edhrec_rank: 1, prices: { usd: "1.50" }, image_uris: { small: "s", normal: "n", art_crop: "a" },
};
const FIRE_ICE = {
  id: "fi", name: "Fire // Ice", cmc: 4, type_line: "Instant // Instant", color_identity: ["R", "U"], legalities: { commander: "legal" },
  prices: { usd: null, usd_foil: "0.50" },
  card_faces: [
    { name: "Fire", mana_cost: "{1}{R}", oracle_text: "Fire deals 2 damage.", image_uris: { normal: "f" } },
    { name: "Ice", mana_cost: "{1}{U}", oracle_text: "Tap target permanent.", image_uris: { normal: "i" } },
  ],
};

describe("scryfall", () => {
  test("summarize: single and split cards", () => {
    const s = scryfall.summarize(SOL_RING);
    assert.equal(s.usd, 1.5);
    assert.equal(s.commander_legal, true);
    assert.equal(s.game_changer, true);
    assert.deepEqual(s.images, { small: "s", normal: "n", art_crop: "a" });
    const f = scryfall.summarize(FIRE_ICE);
    assert.equal(f.mana_cost, "{1}{R} // {1}{U}");
    assert.equal(f.oracle_text, "Fire: Fire deals 2 damage.\n//\nIce: Tap target permanent.");
    assert.equal(f.usd, 0.5);
    assert.equal(f.images.back, "i");
  });

  test("collection: batches, face names, fuzzy fallback, cache", async () => {
    const f = mockFetch((method, url) => {
      if (method === "POST") return { data: [SOL_RING, FIRE_ICE] };
      if (url.includes("fuzzy=Skulclamp")) return { ...SOL_RING, name: "Skullclamp", id: "sk" };
      return { status: 404, error: {} };
    });
    restore = f.restore;
    const r = await scryfall.collection(["Sol Ring", "Ice", "Skulclamp", "Not A Card", "Sol Ring"]);
    assert.deepEqual(Object.keys(r.found).sort(), ["Ice", "Skulclamp", "Sol Ring"]);
    assert.equal(r.found.Ice.name, "Fire // Ice");
    assert.equal(r.found.Skulclamp.name, "Skullclamp");
    assert.deepEqual(r.missing, ["Not A Card"]);
    assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
    assert.deepEqual(f.calls[0].body.identifiers.length, 4); // deduplicated
    const again = await scryfall.collection(["Sol Ring", "Fire"]); // both cached by name / face name
    assert.equal(again.found.Fire.name, "Fire // Ice");
    assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
  });
});

describe("edhrec", () => {
  test("slugs", () => {
    assert.equal(edhrec.slugify("Krenko, Mob Boss"), "krenko-mob-boss");
    assert.equal(edhrec.slugify("Atraxa, Praetors' Voice"), "atraxa-praetors-voice");
    assert.equal(edhrec.slugify("Lim-Dûl the Necromancer"), "lim-dul-the-necromancer");
    assert.equal(edhrec.slugify("Esika, God of the Tree // The Prismatic Bridge"), "esika-god-of-the-tree");
    assert.equal(edhrec.COLOR_SLUGS[edhrec.colorKey("RB")], "rakdos");
  });

  test("commander page digest merges lists; partner order falls back", async () => {
    const page = {
      header: "Krenko",
      container: { json_dict: { card: { num_decks: 100, color_identity: ["R"] }, cardlists: [
        { tag: "highsynergycards", cardviews: [{ name: "Goblin Chieftain", synergy: 0.5, num_decks: 50, potential_decks: 100 }] },
        { tag: "creatures", cardviews: [{ name: "Goblin Chieftain", lift: 2 }, { name: "Skirk Prospector", synergy: 0.3 }] },
      ] } },
      panels: { taglinks: [{ value: "Tokens", slug: "tokens", count: 40 }] },
    };
    const f = mockFetch((_m, url) => (url.includes("b-a") ? page : { status: 404, error: {} }));
    restore = f.restore;
    const p = await edhrec.commander(["A", "B"]);
    assert.ok(f.calls.at(-1)!.url.endsWith("/commanders/b-a.json"));
    assert.equal(p.cards["Goblin Chieftain"].inclusion, 0.5);
    assert.equal(p.cards["Goblin Chieftain"].lift, 2);
    assert.deepEqual(p.cards["Goblin Chieftain"].lists, ["highsynergycards", "creatures"]);
    assert.deepEqual(p.themes, [{ theme: "Tokens", slug: "tokens", count: 40 }]);
    assert.deepEqual(p.color_identity, ["R"]);
  });
});

describe("archidekt", () => {
  const RAW = {
    id: 1, name: "Fun With Fungus", deckFormat: 3, updatedAt: "2018-03-12T05:12:58Z", owner: { username: "gategeek42" },
    categories: [
      { name: "Commander", isPremier: true, includedInDeck: true },
      { name: "Maybeboard", isPremier: false, includedInDeck: false },
      { name: "Sideboard", isPremier: false, includedInDeck: true },
    ],
    cards: [
      { quantity: 1, categories: ["Commander"], card: { oracleCard: { name: "Thelon of Havenwood" } } },
      { quantity: 1, categories: null, card: { oracleCard: { name: "Sol Ring" } } },
      { quantity: 10, categories: ["Land"], card: { oracleCard: { name: "Forest" } } },
      { quantity: 1, categories: ["Maybeboard"], card: { oracleCard: { name: "Fungal Sprouting" } } },
      { quantity: 1, categories: ["Sideboard"], card: { oracleCard: { name: "Naturalize" } } },
    ],
  };

  test("ids, board mapping and categories as blocks", async () => {
    assert.equal(archidekt.deckId("https://archidekt.com/decks/123456/my_deck"), "123456");
    assert.equal(archidekt.deckId("https://archidekt.com/api/decks/77/"), "77");
    assert.equal(archidekt.deckId("42"), "42");
    const f = mockFetch(() => RAW);
    restore = f.restore;
    const d = await archidekt.pull("https://archidekt.com/decks/1/fun", { slug: "fungus" });
    assert.deepEqual(d.commanders, ["Thelon of Havenwood"]);
    assert.deepEqual(d.boards.mainboard, { "Sol Ring": 1, Forest: 10 });
    assert.deepEqual(d.boards.maybeboard, { "Fungal Sprouting": 1 });
    assert.deepEqual(d.boards.sideboard, { Naturalize: 1 });
    assert.deepEqual(d.blocks, [{ name: "Land", purpose: "", cards: ["Forest"], suggested: false }]);
    assert.deepEqual(d.sources, { archidekt: "https://archidekt.com/decks/1" });
    assert.equal(d.count(), 12);
    assert.deepEqual(d.remote?.commanders, { "Thelon of Havenwood": 1 });
  });
});

describe("moxfield", () => {
  test("public id and the no-approved-UA path", async () => {
    assert.equal(moxfield.publicId("https://moxfield.com/decks/abc-DEF_1?x=1"), "abc-DEF_1");
    delete process.env.MOXFIELD_USER_AGENT;
    await assert.rejects(() => moxfield.fetchDeck("abc"), moxfield.MoxfieldUnavailable);
  });
});

describe("spellbook", () => {
  const variant = (id: string, names: string[], produces: string[], popularity = 10) => ({
    id, popularity, bracketTag: "S", manaNeeded: "{2}", manaValueNeeded: 2, identity: "U",
    uses: names.map((n) => ({ card: { name: n, imageUriFrontNormal: `https://img/${n}.jpg` }, zoneLocations: ["B"], mustBeCommander: false, battlefieldCardState: "" })),
    requires: [{ template: { name: "A creature with power 3 or greater" } }], produces: produces.map((p) => ({ feature: { name: p } })),
    easyPrerequisites: "All permanents on the battlefield.", notablePrerequisites: "", description: "Step one.\nStep two {C}{C}.",
  });

  test("request body and normalization", async () => {
    assert.deepEqual(spellbook.body(["Tezzeret the Seeker"], { "Sol Ring": 1, Island: 10 }), {
      commanders: [{ card: "Tezzeret the Seeker" }], main: [{ card: "Island", quantity: 10 }, { card: "Sol Ring", quantity: 1 }],
    });
    const f = mockFetch((_m, url) =>
      url.includes("find-my-combos")
        ? { results: { identity: "UB", included: [variant("1-2", ["Dramatic Reversal", "Isochron Scepter"], ["Infinite colorless mana"])],
            almostIncluded: [variant("3-4", ["Cybermen Squadron", "Blightsteel Colossus"], ["Each opponent loses the game"], 50)],
            almostIncludedByAddingColors: [variant("x", ["A", "B"], ["Infinite mana"])] } }
        : { bracketTag: "S", cards: [{ card: { name: "The One Ring" }, gameChanger: true }],
            combos: [{ combo: { id: "1-2" }, definitelyTwoCard: true, speed: 3, relevant: true }] },
    );
    restore = f.restore;
    const r = await spellbook.findCombos(["Isochron Scepter"], { "Dramatic Reversal": 1, "Cybermen Squadron": 1 });
    const c = r.included[0];
    assert.equal(c.url, "https://commanderspellbook.com/combo/1-2/");
    assert.deepEqual(c.missing, []);
    assert.deepEqual(c.steps, ["Step one.", "Step two {C}{C}."]);
    assert.deepEqual(c.cards[0].zones, ["battlefield"]);
    assert.deepEqual(c.requires, ["A creature with power 3 or greater"]);
    assert.equal(c.infinite, true);
    assert.equal(c.bracket, "Spicy");
    assert.deepEqual(r.almost[0].missing, ["Blightsteel Colossus"]);
    assert.equal(r.almost[0].wins, true);
    assert.equal(r.almost_other_colors, 1);
    const est = await spellbook.estimateBracket([], {});
    assert.equal(est.label, "Spicy");
    assert.deepEqual(est.game_changers, ["The One Ring"]);
    assert.equal(est.combo_flags["1-2"].two_card, true);
    // POST responses are cached (same body -> no second request)
    await spellbook.findCombos(["Isochron Scepter"], { "Dramatic Reversal": 1, "Cybermen Squadron": 1 });
    assert.equal(f.calls.filter((x) => x.url.includes("find-my-combos")).length, 1);
  });
});
