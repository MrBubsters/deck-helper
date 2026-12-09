import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { HttpError, cache, getJson, requestJson, stableStringify } from "../src/index.ts";
import { rateBuckets, timing } from "../src/http.ts";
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

describe("scryfall: cheapest printing", () => {
  const CHEAP_SOL_RING = { ...SOL_RING, id: "cheap", set: "fdc", collector_number: "286", prices: { usd: "1.14" } };
  const searches = (f: { calls: Array<{ url: string }> }) => f.calls.filter((c) => c.url.includes("/cards/search")).map((c) => new URL(c.url).searchParams);

  test("a name resolves to its cheapest printing, in one search per batch", async () => {
    const f = mockFetch((method, url) => {
      if (method === "POST") return { data: [SOL_RING, FIRE_ICE] };
      if (url.includes("/cards/search")) return { data: [CHEAP_SOL_RING, { ...FIRE_ICE, id: "unpriced", prices: {} }] };
      return { status: 404, error: {} };
    });
    restore = f.restore;
    const r = await scryfall.collection(["Sol Ring", "Fire // Ice"]);
    assert.deepEqual([r.found["Sol Ring"].scryfall_id, r.found["Sol Ring"].usd, r.found["Sol Ring"].set, r.found["Sol Ring"].collector_number], ["cheap", 1.14, "fdc", "286"]);
    assert.equal(r.found["Fire // Ice"].scryfall_id, "fi"); // the other printing has no price: keep the priced one
    assert.equal(searches(f).length, 1);
    assert.equal(searches(f)[0].get("q"), '(!"Sol Ring" or !"Fire // Ice") prefer:usd-low');
    assert.equal((await scryfall.named("Sol Ring")).scryfall_id, "cheap"); // cached under the name
  });

  test("a failed or pricier answer keeps the printing Scryfall gave; long name lists are split", async () => {
    const f = mockFetch((method, url, body) => {
      if (method === "POST") return { data: body.identifiers.map((i: { name: string }) => ({ ...SOL_RING, id: i.name, oracle_id: i.name, name: i.name })) };
      if (url.includes("Sol+Ring")) return { data: [{ ...SOL_RING, id: "pricier", oracle_id: "Sol Ring", prices: { usd: "9.00" } }] };
      return { status: 400, error: {} };
    });
    restore = f.restore;
    const names = ["Sol Ring", ...Array.from({ length: 60 }, (_, i) => `A Card With A Fairly Long Name ${i}`)];
    const r = await scryfall.collection(names);
    assert.equal(Object.keys(r.found).length, 61);
    assert.deepEqual([r.found["Sol Ring"].scryfall_id, r.found["Sol Ring"].usd], ["Sol Ring", 1.5]);
    assert.ok(searches(f).length > 1);
    for (const q of searches(f)) assert.ok(q.get("q")!.length <= 1000);
  });

  test("search prefers the cheapest printing unless the query picks printings", async () => {
    const f = mockFetch(() => ({ data: [CHEAP_SOL_RING] }));
    restore = f.restore;
    assert.equal((await scryfall.search("t:artifact", 5))[0].usd, 1.14);
    await scryfall.search("t:artifact prefer:newest", 5);
    assert.deepEqual(searches(f).map((q) => q.get("q")), ["t:artifact prefer:usd-low", "t:artifact prefer:newest"]);
  });

  test("a search that narrows printings (set, rarity, ...) is not cached as the card's printing", async () => {
    const LEA_SOL_RING = { ...SOL_RING, id: "lea", set: "lea", prices: { usd: "900.00" } };
    const f = mockFetch((method) => (method === "POST" ? { data: [CHEAP_SOL_RING] } : { data: [LEA_SOL_RING] }));
    restore = f.restore;
    assert.equal((await scryfall.search("t:artifact e:lea", 5))[0].usd, 900);
    assert.equal((await scryfall.search("t:artifact (r:rare or set=lea)", 5))[0].usd, 900);
    assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
    await scryfall.collection(["Sol Ring"]); // not answered from the cache: the name lookup runs
    assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
  });

  test("printings: cheapest first, foil price when there is no nonfoil; withPrinting keeps the card's text", async () => {
    const f = mockFetch(() => ({
      data: [
        { ...SOL_RING, id: "old", set: "lea", set_name: "Alpha", collector_number: "270", finishes: ["nonfoil"], prices: { usd: "900.00" } },
        { ...SOL_RING, id: "foil", set: "sld", set_name: "Secret Lair", collector_number: "2132", finishes: ["foil"], prices: { usd: null, usd_foil: "14.25" } },
        { ...CHEAP_SOL_RING, set_name: "Commander", finishes: ["nonfoil"] },
        { ...SOL_RING, id: "other", name: "Sol Ringer" },
      ],
    }));
    restore = f.restore;
    const list = await scryfall.printings("Sol Ring");
    assert.deepEqual(list.map((p) => [p.scryfall_id, p.usd]), [["cheap", 1.14], ["foil", 14.25], ["old", 900]]);
    assert.equal(searches(f)[0].get("unique"), "prints");
    const base = scryfall.summarize(CHEAP_SOL_RING);
    const shown = scryfall.withPrinting(base, scryfall.summarize({ ...SOL_RING, id: "old", set: "lea", oracle_text: "other text", prices: { usd: "900.00" } }));
    assert.deepEqual([shown.scryfall_id, shown.set, shown.usd, shown.oracle_text], ["old", "lea", 900, base.oracle_text]);
    assert.equal(scryfall.withPrinting(base, scryfall.summarize({ ...SOL_RING, oracle_id: "another card" })), base);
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

describe("http rate limiting", () => {
  /** fetch stub: answers from `reply(n)` (n = call number) and records when each call happened. */
  const stubFetch = (reply: (n: number, url: string) => Response) => {
    const at: Array<{ url: string; t: number }> = [];
    const m = mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      at.push({ url: String(input), t: Date.now() });
      return reply(at.length, String(input));
    });
    restore = () => m.mock.restore();
    return at;
  };
  const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  const tooMany = (headers: Record<string, string> = {}) => new Response("slow down", { status: 429, headers });

  afterEach(() => { timing.scale = 1; });

  test("Scryfall's 2/second endpoints get their own bucket on top of the host's", () => {
    assert.deepEqual(rateBuckets(new URL("https://api.scryfall.com/cards/collection")), ["api.scryfall.com", "api.scryfall.com/cards/collection"]);
    assert.deepEqual(rateBuckets(new URL("https://api.scryfall.com/cards/named?fuzzy=x")), ["api.scryfall.com", "api.scryfall.com/cards/named"]);
    assert.deepEqual(rateBuckets(new URL("https://api.scryfall.com/cards/abc")), ["api.scryfall.com"]);
    assert.deepEqual(rateBuckets(new URL("https://api.scryfall.com/cards/searchy")), ["api.scryfall.com"]);
  });

  test("concurrent /cards/collection requests are spaced 500 ms apart", async () => {
    const at = stubFetch(() => ok());
    const u = "https://api.scryfall.com/cards/collection";
    await Promise.all([1, 2, 3].map((i) => requestJson("POST", u, { body: { i } })));
    assert.equal(at.length, 3);
    for (let i = 1; i < at.length; i++) assert.ok(at[i].t - at[i - 1].t >= 480, `gap ${at[i].t - at[i - 1].t} ms`);
  });

  test("a 429 honours Retry-After and holds back other requests to the host", async () => {
    const at = stubFetch((n) => (n === 1 ? tooMany({ "retry-after": "0.4" }) : ok()));
    const first = requestJson("POST", "https://api.scryfall.com/cards/collection", { body: { a: 1 } });
    while (!at.length) await new Promise((r) => setTimeout(r, 10)); // the 429 has arrived
    const other = getJson("https://api.scryfall.com/cards/abc");
    assert.deepEqual(await first, { ok: true });
    assert.deepEqual(await other, { ok: true });
    assert.equal(at.length, 3);
    for (const later of at.slice(1)) assert.ok(later.t - at[0].t >= 380, `request ${later.url} only waited ${later.t - at[0].t} ms`);
  });

  test("without Retry-After, Scryfall's documented 30 s lockout is waited out", async () => {
    timing.scale = 0.01; // 30 s -> 300 ms
    const at = stubFetch((n) => (n === 1 ? tooMany() : ok()));
    assert.deepEqual(await requestJson("POST", "https://api.scryfall.com/cards/collection", { body: { b: 1 } }), { ok: true });
    assert.equal(at.length, 2);
    assert.ok(at[1].t - at[0].t >= 280, `retried after ${at[1].t - at[0].t} ms`);
  });

  test("a persistent 429 gives up with the real response", async () => {
    timing.scale = 0;
    const at = stubFetch(() => tooMany());
    await assert.rejects(
      () => requestJson("POST", "https://api.scryfall.com/cards/collection", { body: { c: 1 } }),
      (e) => e instanceof HttpError && e.status === 429 && e.body === "slow down",
    );
    assert.equal(at.length, 3);
  });
});
