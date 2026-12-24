#!/usr/bin/env node
/**
 * dh: the deck-helper command line. Output is JSON (agent-friendly) unless a command says otherwise
 * (--brief, --text, export). Run `dh --help` or `dh <group> --help`.
 */

import { readFileSync } from "node:fs";
import {
  BadRequest, Deck, DeckConflict, DeckStoreUnavailable, FileStore, HttpError, NotFound, analysis, cache, closeDeckStore, config, copyStore, deckStore, edhrec,
  moxfield, paths, recommend, scryfall, service as svc, type Candidate,
} from "@deck-helper/core";
import { type CommandSpec, UsageError, parse, usage } from "./args.ts";

/** Print a result (or a promise of one) as JSON. Return or await it so errors reach main(). */
const emit = async (obj: unknown): Promise<void> => {
  process.stdout.write(JSON.stringify(await obj, null, 2) + "\n");
};
const fixed2 = (n: number) => n.toFixed(2);

/** Accept "Card A" "Card B" or a single "Card A; Card B" / newline list. */
const names = (list: string[]) => list.flatMap((n) => n.replaceAll("\n", ";").split(";").map((x) => x.trim()).filter(Boolean));

function brief(c: Candidate): string {
  const bits = [fixed2(c.score), c.name, `[${c.mana_cost || "-"}]`, c.type_line ?? ""];
  if (c.usd != null) bits.push(`$${fixed2(c.usd)}`);
  if (c.game_changer) bits.push("GC");
  if (c.roles.length) bits.push(`{${c.roles.join(",")}}`);
  return bits.join("  ") + "\n      " + c.why.join("; ");
}

const BOARD = ["mainboard", "maybeboard", "sideboard"] as const;
const BUDGET = ["budget", "expensive"] as const;

/** Runs a command. A number it returns is the exit code (default 0). */
type Handler = (a: Record<string, any>) => Promise<void | number> | void | number;

/** Prints a store copy's report; exit code 1 when any deck failed, so scripts don't take a partial copy for a backup. */
async function emitCopy(copy: ReturnType<typeof copyStore>): Promise<number> {
  const result = await copy;
  await emit(result);
  if (!result.failed.length) return 0;
  console.error(`dh: ${result.failed.length} of ${result.failed.length + result.copied.length + result.skipped.length} decks failed to copy (see "failed")`);
  return 1;
}
interface Command extends CommandSpec {
  run: Handler;
}
type Group = { help: string; commands: Record<string, Command> };

// ---------------- commands ----------------

const TOP: Record<string, Command | Group> = {
  card: {
    help: "Scryfall card lookup (one or many names)",
    positionals: [{ name: "names", variadic: true }],
    options: { fuzzy: { type: "boolean", help: "fuzzy-match each name" } },
    async run(a) {
      if (a.names.length === 1 && !a.fuzzy) {
        try {
          return emit(await scryfall.named(a.names[0]));
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          return emit(await scryfall.named(a.names[0], true));
        }
      }
      if (a.fuzzy) return emit(await Promise.all(names(a.names).map((n) => scryfall.named(n, true))));
      const { found, missing } = await scryfall.collection(names(a.names));
      await emit({ cards: Object.values(found), not_found: missing });
    },
  },
  search: {
    help: "Scryfall search (full syntax), ordered by EDHREC rank",
    positionals: [{ name: "query" }],
    options: { limit: { type: "number", default: 50 }, order: { type: "string", default: "edhrec" }, brief: { type: "boolean", help: "one line per card" } },
    async run(a) {
      const res = await scryfall.search(a.query, a.limit, a.order);
      if (!a.brief) return emit(res);
      for (const c of res) console.log(`${c.name}  [${c.mana_cost}]  ${c.type_line}  rank=${c.edhrec_rank}  $${c.usd}`);
    },
  },
  edhrec: {
    help: "Raw EDHREC data",
    commands: {
      commander: {
        help: "Commander page: themes and card lists",
        positionals: [{ name: "commanders", variadic: true }],
        options: { theme: { type: "string" }, budget: { type: "string", choices: BUDGET }, "per-list": { type: "number", default: 15 } },
        run: async (a) => emit(edhrec.summarizePage(await edhrec.commander(a.commanders, a.theme, a.budget), a.perList)),
      },
      theme: {
        help: "Theme page, optionally for one color identity",
        positionals: [{ name: "slug" }],
        options: { colors: { type: "string" }, "per-list": { type: "number", default: 20 } },
        run: async (a) => emit(edhrec.summarizePage(await edhrec.theme(a.slug, a.colors), a.perList)),
      },
      themes: { help: "Every theme slug", options: { limit: { type: "number", default: 500 } }, run: async (a) => emit(await edhrec.listThemes(a.limit)) },
      average: {
        help: "Average decklist",
        positionals: [{ name: "commanders", variadic: true }],
        options: { budget: { type: "string", choices: BUDGET } },
        run: async (a) => emit(await edhrec.averageDeck(a.commanders, a.budget)),
      },
      combos: {
        help: "Popular combos for the commander",
        positionals: [{ name: "commanders", variadic: true }],
        options: { limit: { type: "number", default: 20 } },
        run: async (a) => emit(await edhrec.combos(a.commanders, a.limit)),
      },
    },
  },
  commanders: {
    help: "Find commanders for a mechanic/theme",
    options: {
      text: { type: "string", help: `Scryfall query fragment, e.g. 'o:"sacrifice" o:token'` },
      colors: { type: "string", help: "color identity limit, e.g. BR" },
      theme: { type: "string", help: "EDHREC theme slug, e.g. aristocrats" },
      limit: { type: "number", default: 25 },
    },
    run: async (a) => emit(await recommend.findCommanders(a)),
  },
  recommend: {
    help: "Ranked card candidates from EDHREC + Scryfall",
    options: {
      deck: { type: "string", help: "local deck: uses its commanders and format, excludes cards already in it" },
      format: { type: "string", help: "format when there's no deck (default commander); non-commander formats need --query" },
      commander: { type: "string", multiple: true, help: "commander name (repeat for partners)" },
      colors: { type: "string", help: "color identity when there's no commander (e.g. WB)" },
      theme: { type: "string", multiple: true, help: "EDHREC theme slug" },
      query: { type: "string", multiple: true, help: "extra Scryfall query; color filter auto-added" },
      limit: { type: "number", default: 60 },
      "max-usd": { type: "number" },
      "no-game-changers": { type: "boolean" },
      type: { type: "string", multiple: true, help: "type-line filter, e.g. Creature (OR)" },
      role: { type: "string", multiple: true, choices: [...analysis.ROLES].sort(), help: "role filter (OR)" },
      text: { type: "string", help: "words the oracle text/type line must contain: 'a|b' either, 'a.*b' a then b" },
      new: { type: "boolean", help: "only EDHREC 'new cards' (or use --since)" },
      since: { type: "string", help: "only cards released on/after YYYY-MM-DD" },
      "no-lands": { type: "boolean" },
      "budget-page": { type: "string", choices: BUDGET },
      brief: { type: "boolean", help: "human-readable one-liners" },
      "no-text": { type: "boolean", help: "drop oracle text from JSON" },
    },
    async run(a) {
      const res = await svc.recommendCards({
        deck: a.deck, format: a.format, commanders: a.commander, colors: a.colors, themes: a.theme, queries: a.query, roles: a.role, types: a.type,
        text: a.text, max_usd: a.maxUsd, no_game_changers: a.noGameChangers, new_only: a.new, since: a.since,
        include_lands: !a.noLands, budget_page: a.budgetPage, limit: a.limit, with_text: !a.noText,
      });
      if (!a.brief) return emit(res);
      for (const w of res.warnings) console.log(`! ${w}`);
      console.log(`pool=${(res as any).pool_size}  colors=${(res as any).color_identity}  showing ${res.candidates.length}`);
      for (const c of res.candidates) console.log(brief(c));
    },
  },
  deck: {
    help: "Local deck store",
    commands: {
      list: { help: "All decks", run: () => emit(Deck.listAll()) },
      new: {
        help: "Create a deck",
        positionals: [{ name: "name" }],
        options: {
          format: { type: "string", default: "commander", help: "commander, standard, pauper, modern, brawl, ... (dh deck formats)" },
          commander: { type: "string", multiple: true }, slug: { type: "string" }, notes: { type: "string", help: "the plan" },
          "from-average": { type: "boolean", help: "seed with EDHREC's average deck" }, force: { type: "boolean" },
        },
        run: async (a) => emit(await svc.createDeck(a.name, { format: a.format, commanders: a.commander, notes: a.notes, from_average: a.fromAverage, slug: a.slug, force: a.force })),
      },
      import: {
        help: "Import a text decklist (Moxfield/MTGO/Arena/Archidekt text); '-' reads stdin",
        positionals: [{ name: "file" }],
        options: {
          name: { type: "string", required: true }, format: { type: "string", help: "deck format (default commander)" }, commander: { type: "string", multiple: true }, slug: { type: "string" },
          "moxfield-id": { type: "string", help: "the deck's Moxfield URL or id (links it, marks it synced)" },
          "as-synced": { type: "boolean", help: "treat the imported list as matching the host" }, force: { type: "boolean" },
        },
        async run(a) {
          const text = a.file === "-" ? readFileSync(0, "utf8") : readFileSync(a.file, "utf8");
          const source = a.moxfieldId ? moxfield.deckUrl(moxfield.publicId(a.moxfieldId)) : undefined;
          const r = await svc.importText(text, a.name, { format: a.format, commanders: a.commander, slug: a.slug, source_url: source, force: a.force });
          if (a.asSynced && !source) await svc.markSynced(r.slug);
          await emit(r);
        },
      },
      rename: {
        help: "Rename a deck; its slug (file name) follows the new name",
        positionals: [{ name: "deck" }, { name: "name" }],
        run: (a) => emit(svc.renameDeck(a.deck, a.name)),
      },
      duplicate: {
        help: "Copy a deck under a new name (not linked to the original's Moxfield/Archidekt source)",
        positionals: [{ name: "deck" }],
        options: { name: { type: "string", help: "default: '<name> (copy)'" }, slug: { type: "string" } },
        run: (a) => emit(svc.duplicateDeck(a.deck, { name: a.name, slug: a.slug })),
      },
      "import-url": {
        help: "Import from a deck host URL (Archidekt works; Moxfield needs an approved UA)",
        positionals: [{ name: "url" }],
        options: { name: { type: "string" }, force: { type: "boolean" } },
        run: async (a) => emit(await svc.importUrl(a.url, { name: a.name, force: a.force })),
      },
      show: {
        help: "A deck as JSON (or --text)",
        positionals: [{ name: "deck" }],
        options: { text: { type: "boolean" } },
        async run(a) {
          if (a.text) return void process.stdout.write(await svc.deckText(a.deck));
          await emit(svc.getDeck(a.deck, { history: 10 }));
        },
      },
      add: {
        help: "Add cards (resolved through Scryfall)",
        positionals: [{ name: "deck" }, { name: "cards", variadic: true }],
        options: { board: { type: "string", choices: BOARD, default: "mainboard" }, reason: { type: "string" } },
        run: async (a) => emit(await svc.addCards(a.deck, names(a.cards), { board: a.board, reason: a.reason })),
      },
      remove: {
        help: "Remove one copy of each card",
        positionals: [{ name: "deck" }, { name: "cards", variadic: true }],
        options: { board: { type: "string", choices: BOARD, default: "mainboard" }, reason: { type: "string" } },
        run: (a) => emit(svc.removeCards(a.deck, names(a.cards), { board: a.board, reason: a.reason })),
      },
      move: {
        help: "Move cards between boards",
        positionals: [{ name: "deck" }, { name: "cards", variadic: true }],
        options: { src: { type: "string", choices: BOARD, default: "maybeboard" }, dst: { type: "string", choices: BOARD, default: "mainboard" }, reason: { type: "string" } },
        run: (a) => emit(svc.moveCards(a.deck, names(a.cards), { src: a.src, dst: a.dst, reason: a.reason })),
      },
      cover: {
        help: "Set the deck's cover art: --card <name in deck> | --url <image> | --file <png/jpg/webp/gif> | --clear",
        positionals: [{ name: "deck" }],
        options: { card: { type: "string" }, url: { type: "string" }, file: { type: "string" }, clear: { type: "boolean" } },
        async run(a) {
          if (a.file) {
            const ext = a.file.toLowerCase().split(".").pop() ?? "";
            const type = ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" } as Record<string, string>)[ext] ?? "";
            return emit(svc.uploadCover(a.deck, readFileSync(a.file), type));
          }
          if (!a.card && !a.url && !a.clear) throw new Error("Give --card, --url, --file or --clear");
          await emit(svc.setCover(a.deck, a.clear ? null : { card: a.card, url: a.url }));
        },
      },
      formats: { help: "Formats a deck can use", run: () => emit(svc.listFormats()) },
      format: {
        help: "Change a deck's format (leaving a commander format moves commanders into the main deck)",
        positionals: [{ name: "deck" }, { name: "format" }],
        run: (a) => emit(svc.setFormat(a.deck, a.format)),
      },
      "set-commander": {
        help: "Set the commander(s); replaced commanders return to the 99",
        positionals: [{ name: "deck" }, { name: "commanders", variadic: true }],
        run: async (a) => emit(await svc.setCommanders(a.deck, names(a.commanders))),
      },
      note: {
        help: "Set (or --append to) the deck's plan",
        positionals: [{ name: "deck" }, { name: "text" }],
        options: { append: { type: "boolean" } },
        run: (a) => emit(svc.setNotes(a.deck, a.text, a.append)),
      },
      analyze: {
        help: "Curve, roles, gaps, issues, price",
        positionals: [{ name: "deck" }],
        options: { "role-cards": { type: "boolean", help: "list the cards in each role" } },
        run: async (a) => emit(await svc.analyze(a.deck, a.roleCards)),
      },
      tokens: {
        help: "Tokens and emblems the deck's cards can make, with the cards that make them",
        positionals: [{ name: "deck" }],
        options: { maybe: { type: "boolean", help: "include the maybeboard" }, brief: { type: "boolean" } },
        async run(a) {
          const r = await svc.deckTokens(a.deck, { maybe: a.maybe });
          if (!a.brief) return emit(r);
          console.log(`${r.deck}: ${r.count} token${r.count === 1 ? "" : "s"}`);
          for (const t of r.tokens) console.log(`  ${t.name}${t.power != null ? ` ${t.power}/${t.toughness}` : ""}  [${t.type_line ?? ""}]  <- ${t.from.join(", ")}`);
        },
      },
      manabase: {
        help: "Mana base color analysis: on-curve cast rate and delay per spell, sources per color, +1 land variants",
        positionals: [{ name: "deck" }],
        options: {
          sims: { type: "number", default: 8000 }, "no-variants": { type: "boolean" }, brief: { type: "boolean" }, limit: { type: "number", default: 12 },
        },
        async run(a) {
          const r = await svc.manabase(a.deck, { sims: a.sims, variants: !a.noVariants });
          if (!a.brief) return emit(r);
          const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
          console.log(`${r.deck}: ${pct(r.cast_rate)} on curve, ${r.avg_delay.toFixed(2)} turns avg delay  [${r.rating}]  lands ${r.lands}/${r.deck_size}, ramp ${r.ramp.reduce((s, x) => s + x.qty, 0)}  (${r.sims} games)`);
          for (const [c, v] of Object.entries(r.by_color)) console.log(`  ${c}: ${v.sources} sources, ${v.spells} spells, ${pct(v.cast_rate)} on curve, ${v.avg_delay.toFixed(2)} delay`);
          if (r.variants.length) console.log(`  swap a spell for: ${r.variants.map((v) => `${v.add} ${v.cast_rate_delta >= 0 ? "+" : ""}${(v.cast_rate_delta * 100).toFixed(1)}pt`).join(", ")}`);
          console.log(`  settings: free mulligan ${r.settings.free_mulligan ? "yes" : "no"}${Object.keys(r.settings.discounts).length ? `, discounts ${JSON.stringify(r.settings.discounts)}` : ""}${r.settings.ignore.length ? `, ignoring ${r.settings.ignore.join(", ")}` : ""}`);
          console.log("  hardest on curve:");
          for (const s of r.spells.slice(0, a.limit)) console.log(`    ${pct(s.cast_rate).padStart(6)}  ${s.avg_delay.toFixed(2)}  t${s.turn}  ${s.name}  ${s.mana_cost}`);
          for (const n of r.notes) console.log(`  ! ${n}`);
        },
      },
      "manabase-settings": {
        help: "Save mana analysis settings: --discount '4 The Great Henge' (repeatable; 0 removes), --ignore <card> (repeatable), --free-mulligan/--no-free-mulligan, --clear",
        positionals: [{ name: "deck" }],
        options: {
          discount: { type: "string", multiple: true }, ignore: { type: "string", multiple: true },
          "free-mulligan": { type: "boolean" }, "no-free-mulligan": { type: "boolean" }, clear: { type: "boolean" },
        },
        async run(a) {
          const discounts: Record<string, number> = {};
          for (const x of (a.discount as string[] | undefined) ?? []) {
            const m = /^(\d+)\s+(.+)$/.exec(x.trim());
            if (!m) throw new Error(`--discount takes "<amount> <card name>", got: ${x}`);
            discounts[m[2]] = Number(m[1]);
          }
          await emit(svc.setManabaseSettings(a.deck, {
            clear: a.clear,
            free_mulligan: a.freeMulligan ? true : a.noFreeMulligan ? false : undefined,
            ...(Object.keys(discounts).length ? { discounts } : {}), ...(a.ignore ? { ignore: a.ignore as string[] } : {}),
          }));
        },
      },
      export: {
        help: "The deck as text (Moxfield bulk-edit format)",
        positionals: [{ name: "deck" }],
        options: { "no-maybe": { type: "boolean" }, tags: { type: "boolean", help: "append blocks as Moxfield #tags" } },
        run: async (a) => void process.stdout.write(await svc.deckText(a.deck, { include_maybe: !a.noMaybe, tags: a.tags })),
      },
      diff: { help: "Local vs. last sync snapshot", positionals: [{ name: "deck" }], run: (a) => emit(svc.diff(a.deck)) },
      history: {
        help: "Recent changes with reasons",
        positionals: [{ name: "deck" }],
        options: { n: { type: "number", short: "n", default: 20 } },
        run: (a) => emit(svc.history(a.deck, a.n)),
      },
      oracle: { help: "Every card as one compact line", positionals: [{ name: "deck" }], run: async (a) => emit(await svc.deckOracle(a.deck)) },
      bracket: {
        help: "The Commander bracket the deck's cards put it in, and why",
        positionals: [{ name: "deck" }],
        options: { brief: { type: "boolean" } },
        async run(a) {
          const res = await svc.bracket(a.deck);
          if (!a.brief) return emit(res);
          const b = res.bracket;
          if (!b) return console.log(`${res.deck}: brackets apply to Commander decks only`);
          console.log(`${res.deck}: bracket ${b.bracket} (${b.name})${b.bracket < 5 ? " at least" : ""}${b.complete ? "" : "  [combos, extra turns and land denial not checked]"}`);
          for (const r of b.reasons) console.log(`  ${r.bracket}  ${r.text}: ${r.cards.join(", ")}`);
          if (!b.reasons.length) console.log("  nothing in the list goes beyond bracket 2");
        },
      },
      combos: {
        help: "Combos in the deck and one card away (Commander Spellbook)",
        positionals: [{ name: "deck" }],
        options: { limit: { type: "number", default: 15 }, brief: { type: "boolean" } },
        async run(a) {
          const res = await svc.combos(a.deck, a.limit);
          if (!a.brief) return emit(res);
          const est = res.bracket_estimate ? `Commander Spellbook estimate: ${res.bracket_estimate.label}  |  ` : "";
          console.log(`${est}${res.included.length} combo(s) in deck, ${res.almost_total} one card away`);
          const pieces = (c: { cards: Array<{ name: string }> }) => c.cards.map((x) => x.name).join(" + ");
          for (const c of res.included) {
            const flags = Object.entries(c.flags ?? {}).filter(([k, v]) => v === true && k !== "relevant").map(([k]) => k);
            console.log(`  IN  ${pieces(c)}  ->  ${c.produces.slice(0, 3).join("; ")}${flags.length ? `  [${flags.join(", ")}]` : ""}  ${c.url}`);
          }
          for (const c of res.maybeboard_completes) console.log(`  MAYBE completes: ${pieces(c)}  ->  ${c.produces.slice(0, 2).join("; ")}`);
          for (const c of res.almost) console.log(`  +1  add ${c.missing.join(", ")}: ${pieces(c)}  ->  ${c.produces.slice(0, 2).join("; ")}`);
        },
      },
      blocks: { help: "Blocks (overlapping goal groups) and untagged cards", positionals: [{ name: "deck" }], run: (a) => emit(svc.getBlocks(a.deck)) },
      block: {
        help: "Create / edit / delete one block",
        positionals: [{ name: "deck" }, { name: "name" }],
        options: {
          purpose: { type: "string" }, rename: { type: "string" }, add: { type: "string", variadic: true }, remove: { type: "string", variadic: true },
          accept: { type: "boolean", help: "accept a suggested block" }, delete: { type: "boolean" },
        },
        async run(a) {
          if (a.delete) return emit(svc.deleteBlock(a.deck, a.name));
          await emit(svc.editBlock(a.deck, a.name, { purpose: a.purpose, rename: a.rename, add: a.add.length ? a.add : null, remove: a.remove.length ? a.remove : null, accept: a.accept ? true : null }));
        },
      },
    },
  },
  mox: {
    help: "Moxfield: read with an approved User-Agent, publish via Bulk Edit text",
    commands: {
      decks: { help: "A user's decks (approved UA)", positionals: [{ name: "username", optional: true }], run: async (a) => emit(await moxfield.userDecks(a.username)) },
      pull: {
        help: "Pull one deck (approved UA)",
        positionals: [{ name: "ref" }],
        options: { slug: { type: "string" } },
        async run(a) {
          const d = await moxfield.pull(a.ref, a.slug);
          await emit({ pulled: await d.save({ overwrite: true }), name: d.name, commanders: d.commanders, cards: d.count() });
        },
      },
      "pull-all": {
        help: "Pull all of a user's decks of one format (approved UA)",
        positionals: [{ name: "username", optional: true }],
        options: { format: { type: "string", default: "commander" } },
        async run(a) {
          const out = [];
          for (const info of await moxfield.userDecks(a.username)) {
            if (a.format && info.format !== a.format) continue;
            const d = await moxfield.pull(info.public_id);
            await d.save({ overwrite: true }); // a pull replaces the local deck (moxfield.pull)
            out.push({ slug: d.slug, name: d.name });
          }
          await emit(out);
        },
      },
      push: {
        help: "Bulk Edit text + changes since the last sync",
        positionals: [{ name: "deck" }],
        options: { "text-only": { type: "boolean" } },
        async run(a) {
          const plan = await svc.publishPlan(a.deck);
          if (a.textOnly) return void process.stdout.write(plan.bulk_edit_text);
          await emit(plan);
        },
      },
      "mark-synced": { help: "Record that Moxfield now matches", positionals: [{ name: "deck" }], run: (a) => emit(svc.markSynced(a.deck)) },
      link: { help: "Link the deck to its Moxfield URL", positionals: [{ name: "deck" }, { name: "ref" }], run: (a) => emit(svc.linkSource(a.deck, a.ref)) },
    },
  },
  store: {
    help: "The deck store: files (default) or a PostgreSQL database (DECKHELPER_DATABASE_URL)",
    commands: {
      info: {
        help: "Which store is in use and how many decks and covers it holds",
        async run() {
          const s = await deckStore();
          await emit({ kind: s.kind, location: s.location, decks: (await s.slugs()).length, covers: (await s.covers()).length });
        },
      },
      migrate: {
        help: "Copy the deck files (and uploaded covers) into the database; decks it already has are skipped unless --overwrite",
        options: {
          "from-dir": { type: "string", help: "decks directory to read (default: the decks dir, see `dh paths`)" },
          overwrite: { type: "boolean", help: "replace decks the database already has" },
        },
        async run(a) {
          if (!config.databaseUrl) throw new BadRequest("Set DECKHELPER_DATABASE_URL (in the environment or a .env file) to the database to migrate into.");
          const from = new FileStore(a.fromDir ?? config.decksDir);
          return emitCopy(copyStore(from, await deckStore(), { overwrite: a.overwrite }));
        },
      },
      export: {
        help: "Copy every deck (and uploaded cover) from the current store into a directory of deck files (a backup, or to move back to files)",
        positionals: [{ name: "dir" }],
        options: { overwrite: { type: "boolean", help: "replace deck files the directory already has" } },
        async run(a) {
          return emitCopy(copyStore(await deckStore(), new FileStore(a.dir), { overwrite: a.overwrite }));
        },
      },
    },
  },
  paths: { help: "Where decks, cache and config live", run: () => emit(paths()) },
  cache: {
    help: "Clear cached HTTP responses (optionally by key prefix)",
    positionals: [{ name: "prefix", optional: true }],
    run: (a) => emit({ deleted: cache().clear(a.prefix ?? "") }),
  },
};

// ---------------- dispatch ----------------

function topHelp(): string {
  const rows = Object.entries(TOP).map(([k, v]) => `  ${k.padEnd(12)} ${v.help}`);
  return ["usage: dh <command> ...", "", "Commander deck helper: Scryfall + EDHREC + Commander Spellbook, local deck store.", "", "commands:", ...rows, "", "Run `dh <command> --help` for details."].join("\n");
}

function groupHelp(name: string, g: Group): string {
  return [`usage: dh ${name} <command> ...`, "", g.help, "", "commands:", ...Object.entries(g.commands).map(([k, c]) => `  ${k.padEnd(14)} ${c.help}`)].join("\n");
}

export async function main(argv: string[]): Promise<number> {
  Deck.filePaths = true; // `dh deck show ./x.json`: the CLI may read deck files by path (the servers may not)
  try {
    const [first, ...rest] = argv;
    if (!first || first === "-h" || first === "--help") {
      console.log(topHelp());
      return first ? 0 : 2;
    }
    const entry = TOP[first];
    if (!entry) throw new UsageError(`unknown command '${first}'`);
    let cmd: Command, args: string[], path: string;
    if ("commands" in entry) {
      const [sub, ...more] = rest;
      if (!sub || sub === "-h" || sub === "--help") {
        console.log(groupHelp(first, entry));
        return sub ? 0 : 2;
      }
      if (!entry.commands[sub]) throw new UsageError(`unknown command '${first} ${sub}'`);
      [cmd, args, path] = [entry.commands[sub], more, `${first} ${sub}`];
    } else [cmd, args, path] = [entry, rest, first];
    if (args.includes("-h") || args.includes("--help")) {
      console.log(usage(path, cmd));
      return 0;
    }
    return (await cmd.run(parse(cmd, args))) ?? 0;
  } catch (e) {
    if (e instanceof UsageError) console.error(`dh: ${e.message}\n(run \`dh --help\`)`);
    else if (e instanceof DeckStoreUnavailable) console.error(`dh: ${e.message}`);
    else if (e instanceof NotFound || e instanceof BadRequest || e instanceof DeckConflict || e instanceof moxfield.MoxfieldUnavailable) console.error(e.message);
    else if (e instanceof HttpError) console.error(`HTTP error ${e.status}: ${e.url}`);
    else throw e;
    return e instanceof UsageError ? 2 : 1;
  } finally {
    await closeDeckStore(); // a database connection would otherwise hold the process open
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));

