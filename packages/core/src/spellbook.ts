/**
 * Commander Spellbook client: combos in a decklist and a bracket estimate.
 *
 * Commander Spellbook (https://commanderspellbook.com, run with EDHREC) has an open JSON API:
 *   POST /find-my-combos     {"commanders": [{"card": name}], "main": [{"card": name, "quantity": n}]}
 *   POST /estimate-bracket   same body
 * No key is needed. Responses are cached for a day. Credit "Combo data from Commander Spellbook" with a
 * link wherever combo data is shown.
 */

import { config } from "./config.ts";
import { byCodepoint } from "./deck.ts";
import { requestJson } from "./http.ts";

export const API = "https://backend.commanderspellbook.com";
export const SITE = "https://commanderspellbook.com";

export const BRACKET_TAGS: Record<string, string> = {
  E: "Exhibition", C: "Core", O: "Oddball", P: "Powerful", S: "Spicy", R: "Ruthless", B: "Banned",
};
const ZONES: Record<string, string> = { B: "battlefield", H: "hand", G: "graveyard", E: "exile", L: "library", C: "command zone" };
/** Results that end the game or take it over: worth flagging when judging a deck's power. */
const WIN_WORDS = ["win the game", "loses the game", "infinite damage", "infinite lifeloss", "infinite life loss",
  "infinite mill", "infinite combat", "infinite turns"];

export interface ComboCard {
  name: string;
  image: string | null;
  zones: string[];
  must_be_commander: boolean;
  state: string;
  in_deck: boolean;
}
export interface ComboFlags {
  two_card: boolean;
  arguably_two_card: boolean;
  speed: number | null;
  lock: boolean;
  extra_turns: boolean;
  mass_land_denial: boolean;
  skip_turns: boolean;
  controls_opponents: boolean;
  relevant: boolean;
}
export interface Combo {
  id: string;
  url: string;
  cards: ComboCard[];
  missing: string[];
  requires: string[];
  produces: string[];
  wins: boolean;
  infinite: boolean;
  prerequisites: string[];
  steps: string[];
  mana_needed: string;
  mana_value_needed: number | null;
  identity: string | null;
  popularity: number;
  bracket_tag: string | null;
  bracket: string | null;
  flags?: Partial<ComboFlags>;
}
export interface BracketEstimate {
  tag: string | null;
  label: string | null;
  combo_flags: Record<string, ComboFlags>;
  game_changers: string[];
  mass_land_denial: string[];
  extra_turns: string[];
  banned: string[];
}

type Raw = any; // Spellbook variant objects are large; we read the documented fields.

export function body(commanders: string[], main: Record<string, number>) {
  return {
    commanders: commanders.map((c) => ({ card: c })),
    main: Object.entries(main).sort(([a], [b]) => byCodepoint(a, b)).map(([n, q]) => ({ card: n, quantity: Math.trunc(q) })),
  };
}

const post = (path: string, b: unknown): Promise<Raw> => requestJson("POST", `${API}${path}`, { body: b, ttl: config.ttlSpellbook });

export const comboUrl = (id: string) => `${SITE}/combo/${id}/`;

export function normalize(v: Raw, have: Set<string>): Combo {
  const cards: ComboCard[] = (v.uses ?? []).map((u: Raw) => {
    const c = u.card ?? {};
    return {
      name: c.name,
      image: c.imageUriFrontNormal ?? c.imageUriFrontSmall ?? null,
      zones: (u.zoneLocations ?? []).map((z: string) => ZONES[z] ?? z),
      must_be_commander: Boolean(u.mustBeCommander),
      state: ["battlefieldCardState", "exileCardState", "graveyardCardState", "libraryCardState"].map((k) => u[k]).find(Boolean) ?? "",
      in_deck: have.has(c.name),
    };
  });
  const produces: string[] = (v.produces ?? []).filter((p: Raw) => p.feature).map((p: Raw) => p.feature.name);
  const text = produces.join(" ").toLowerCase();
  return {
    id: v.id,
    url: comboUrl(v.id ?? ""),
    cards,
    missing: cards.filter((c) => !c.in_deck).map((c) => c.name),
    requires: (v.requires ?? []).filter((r: Raw) => r.template).map((r: Raw) => r.template.name),
    produces,
    wins: WIN_WORDS.some((w) => text.includes(w)),
    infinite: text.includes("infinite"),
    prerequisites: [v.easyPrerequisites, v.notablePrerequisites].filter(Boolean),
    steps: String(v.description ?? "").split("\n").filter((s) => s.trim()),
    mana_needed: v.manaNeeded ?? "",
    mana_value_needed: v.manaValueNeeded ?? null,
    identity: v.identity ?? null,
    popularity: v.popularity ?? 0,
    bracket_tag: v.bracketTag ?? null,
    bracket: BRACKET_TAGS[v.bracketTag ?? ""] ?? v.bracketTag ?? null,
  };
}

/** Find My Combos, normalized. `main` excludes commanders. */
export async function findCombos(commanders: string[], main: Record<string, number>) {
  const have = new Set([...commanders, ...Object.keys(main)]);
  const res = (await post("/find-my-combos?limit=1000", body(commanders, main))).results ?? {};
  return {
    identity: (res.identity ?? null) as string | null,
    included: (res.included ?? []).map((v: Raw) => normalize(v, have)) as Combo[],
    almost: (res.almostIncluded ?? []).map((v: Raw) => normalize(v, have)) as Combo[],
    almost_other_colors: (res.almostIncludedByAddingColors ?? []).length as number,
  };
}

/** Spellbook's bracket estimate for the deck, plus per-combo power flags keyed by combo id. */
export async function estimateBracket(commanders: string[], main: Record<string, number>): Promise<BracketEstimate> {
  const r = await post("/estimate-bracket", body(commanders, main));
  const flags: Record<string, ComboFlags> = {};
  for (const c of r.combos ?? []) {
    const id = c.combo?.id;
    if (!id) continue;
    flags[id] = {
      two_card: Boolean(c.definitelyTwoCard),
      arguably_two_card: Boolean(c.arguablyTwoCard),
      speed: c.speed ?? null,
      lock: Boolean(c.lock),
      extra_turns: Boolean(c.extraTurn),
      mass_land_denial: Boolean(c.massLandDenial),
      skip_turns: Boolean(c.skipTurns),
      controls_opponents: Boolean(c.controlAllOpponents || c.controlSomeOpponents),
      relevant: Boolean(c.relevant),
    };
  }
  const cards: Raw[] = r.cards ?? [];
  const names = (pred: (c: Raw) => boolean) => cards.filter(pred).map((c) => c.card?.name);
  return {
    tag: r.bracketTag ?? null,
    label: BRACKET_TAGS[r.bracketTag ?? ""] ?? r.bracketTag ?? null,
    combo_flags: flags,
    game_changers: names((c) => c.gameChanger),
    mass_land_denial: names((c) => c.massLandDenial),
    extra_turns: names((c) => c.extraTurn),
    banned: names((c) => c.banned),
  };
}
