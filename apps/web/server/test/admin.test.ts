import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { Deck, FileStore } from "@deck-helper/core";
import { PostgresStore, createPool } from "@deck-helper/store-postgres";
import { runAdmin } from "../admin.ts";
import { BUDGET_USED_UP, apiErrorMessage, isBudgetError } from "../agent.ts";
import { estimateCost, migrateUsageTable, monthlyUsage, recordUsage } from "../usage.ts";
import { testDatabase } from "./hosted.ts";

const quiet = { log: console.log, error: console.error };
let output: string[] = [];
before(() => {
  console.log = (...args: unknown[]) => void output.push(args.join(" "));
  console.error = (...args: unknown[]) => void output.push(args.join(" "));
});
after(() => Object.assign(console, quiet));

async function admin(url: string, ...args: string[]): Promise<{ code: number; text: string }> {
  output = [];
  const code = await runAdmin([...args, "--db", url]);
  return { code, text: output.join("\n") };
}

/** A deck store on the database as one account (or no owner), closed after `fn`. */
async function asOwner<T>(url: string, email: string | undefined, fn: (store: PostgresStore) => Promise<T>): Promise<T> {
  const store = await PostgresStore.open(url, { ownerEmail: email, max: 1 });
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}

const deck = (name: string, notes = "") => new Deck({ name, notes }).toJSON();

describe("dh-web users", () => {
  test("add, list, role, and remove (which refuses while someone has decks)", async () => {
    const { url } = await testDatabase();
    assert.equal((await admin(url, "users", "add", "Owner@Example.com", "--admin")).code, 0);
    assert.equal((await admin(url, "users", "add", "friend@example.com")).code, 0);
    assert.match((await admin(url, "users", "add", "friend@example.com")).text, /already allowed/);
    assert.match((await admin(url, "users", "add", "not-an-email")).text, /isn't an email/);

    const list = (await admin(url, "users", "list")).text;
    assert.match(list, /owner@example\.com\s+admin/);
    assert.match(list, /friend@example\.com\s+member\s+0 decks/);

    assert.equal((await admin(url, "users", "role", "friend@example.com", "admin")).code, 0);
    assert.match((await admin(url, "users", "list")).text, /friend@example\.com\s+admin/);
    assert.equal((await admin(url, "users", "role", "friend@example.com", "root")).code, 1);

    await asOwner(url, "friend@example.com", (store) => store.put("kept", deck("Kept")));

    const refused = await admin(url, "users", "remove", "friend@example.com");
    assert.equal(refused.code, 1);
    assert.match(refused.text, /has 1 decks/);
    assert.match((await admin(url, "users", "list")).text, /friend@example\.com/, "still there after the refusal");
    // a request of friend's that is still running when the account goes (the server's store for their id)
    const pool = createPool(url, { max: 1 });
    try {
      const { rows } = await pool.query<{ id: string }>(`SELECT id FROM "user" WHERE email = 'friend@example.com'`);
      const inFlight = PostgresStore.forPool(pool, rows[0].id);
      const removed = await admin(url, "users", "remove", "friend@example.com", "--delete-decks");
      assert.equal(removed.code, 0);
      assert.match(removed.text, /deleted 1 decks/);
      assert.doesNotMatch((await admin(url, "users", "list")).text, /friend@example\.com/);
      // ...can't bring decks or covers back for an account that no longer exists
      await assert.rejects(inFlight.put("late", deck("Late")), /account was removed/);
      await assert.rejects(inFlight.put("late", deck("Late"), { overwrite: true }), /account was removed/);
      await assert.rejects(inFlight.putCover("late-1.png", new Uint8Array([1]), "image/png"), /account was removed/);
      const left = await pool.query(`SELECT 1 FROM owned_decks WHERE owner_id = $1 UNION ALL SELECT 1 FROM owned_deck_covers WHERE owner_id = $1`, [rows[0].id]);
      assert.equal(left.rows.length, 0, "nothing left without an owner");
    } finally {
      await pool.end();
    }
    assert.equal((await admin(url, "users", "remove", "nobody@example.com")).code, 1);
  });

  test("claim-decks gives the decks with no owner to an account, never overwriting one", async () => {
    const { url } = await testDatabase();
    // decks moved in before accounts existed (dh store migrate): no owner
    await asOwner(url, undefined, async (store) => {
      await store.put("krenko", { ...deck("Krenko", "unowned krenko"), cover: { upload: "krenko-1.png" } });
      await store.put("atraxa", { ...deck("Atraxa"), cover: { upload: "atraxa-1.png" } });
      await store.putCover("krenko-1.png", new Uint8Array([1, 2, 3]), "image/png");
      await store.putCover("atraxa-1.png", new Uint8Array([4, 5, 6]), "image/png");
    });
    await admin(url, "users", "add", "owner@example.com", "--admin");
    await assert.rejects(PostgresStore.open(url), /set DECKHELPER_OWNER/, "a front end without a login must say whose decks");
    await asOwner(url, "owner@example.com", (store) => store.put("atraxa", deck("Atraxa", "the account's own")));
    assert.match((await admin(url, "users", "list")).text, /2 decks have no owner/);

    const claimed = await admin(url, "users", "claim-decks", "owner@example.com");
    assert.equal(claimed.code, 0, claimed.text);
    assert.match(claimed.text, /gave 1 decks to owner@example\.com: krenko/);
    assert.match(claimed.text, /still unowned.*atraxa/);
    await asOwner(url, "owner@example.com", async (store) => {
      assert.deepEqual(await store.slugs(), ["atraxa", "krenko"]);
      assert.equal((await store.get("atraxa"))!.data.notes, "the account's own", "not overwritten");
      assert.equal((await store.get("krenko"))!.data.notes, "unowned krenko");
      assert.deepEqual(await store.getCover("krenko-1.png"), new Uint8Array([1, 2, 3]));
      assert.deepEqual(await store.covers(), ["krenko-1.png"], "only the claimed deck's cover moves");
    });
    // the deck that stayed unowned keeps its uploaded image
    const pool = createPool(url, { max: 1 });
    try {
      assert.deepEqual(await PostgresStore.forPool(pool, "").getCover("atraxa-1.png"), new Uint8Array([4, 5, 6]));
    } finally {
      await pool.end();
    }
    assert.equal((await admin(url, "users", "claim-decks", "stranger@example.com")).code, 1);
  });

  test("needs a database", async () => {
    const previous = process.env.DECKHELPER_DATABASE_URL;
    delete process.env.DECKHELPER_DATABASE_URL;
    output = [];
    assert.equal(await runAdmin(["users", "list"]), 1);
    assert.match(output.join("\n"), /DECKHELPER_DATABASE_URL/);
    if (previous !== undefined) process.env.DECKHELPER_DATABASE_URL = previous;
  });
});

describe("dh-web and dh-mcp without a login, on a database that has accounts", () => {
  const PROGRAMS = {
    web: { main: join(import.meta.dirname, "../main.ts"), args: ["--no-browser"], serving: "deck-helper web:" },
    mcp: { main: join(import.meta.dirname, "../../../../packages/mcp/src/main.ts"), args: ["--http"], serving: "deck-helper MCP" },
  };
  /** Starts dh-web (local mode) or dh-mcp as its own process; resolves when it exits, or when it says it's serving (then stops it). */
  function start(url: string, owner: string, program: keyof typeof PROGRAMS = "web"): Promise<{ code: number | null; out: string }> {
    const { main, args, serving } = PROGRAMS[program];
    const root = mkdtempSync(join(tmpdir(), "dh-web-start-"));
    const env = {
      ...process.env, DECKHELPER_DATABASE_URL: url, DECKHELPER_OWNER: owner, DECKHELPER_AUTH_SECRET: "",
      DECKHELPER_CONFIG_DIR: join(root, "config"), DECKHELPER_DECKS_DIR: join(root, "decks"), DECKHELPER_CACHE_DIR: join(root, "cache"),
    };
    const port = String(40000 + Math.floor(Math.random() * 10000));
    // spawn, not spawnSync: the test database is served from this process, so its event loop must keep running
    const child = spawn(process.execPath, [main, ...args, "--port", port], { env });
    let out = "";
    return new Promise((done) => {
      const read = (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes(serving)) child.kill();
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("exit", (code) => done({ code, out }));
    });
  }

  test("refuses to start without DECKHELPER_OWNER, or with an unknown one, and says why", async () => {
    const { url } = await testDatabase();
    await admin(url, "users", "add", "owner@example.com", "--admin");
    const missing = await start(url, "");
    assert.equal(missing.code, 1, missing.out);
    assert.match(missing.out, /set DECKHELPER_OWNER/);
    assert.doesNotMatch(missing.out, /deck-helper web:/, "never started serving");
    const unknown = await start(url, "nobody@example.com");
    assert.equal(unknown.code, 1, unknown.out);
    assert.match(unknown.out, /nobody@example\.com isn't an account/);
    const ok = await start(url, "owner@example.com");
    assert.match(ok.out, /deck-helper web:/, "starts with a known owner");
  });

  test("dh-mcp refuses to start without DECKHELPER_OWNER too, instead of serving tools that all fail", async () => {
    const { url } = await testDatabase();
    await admin(url, "users", "add", "owner@example.com", "--admin");
    const missing = await start(url, "", "mcp");
    assert.equal(missing.code, 1, missing.out);
    assert.match(missing.out, /dh-mcp: .*set DECKHELPER_OWNER/);
    assert.doesNotMatch(missing.out, /deck-helper MCP/, "never started serving");
    const ok = await start(url, "owner@example.com", "mcp");
    assert.match(ok.out, /deck-helper MCP/, "starts with a known owner");
  });
});

describe("dh-web import-decks / export-decks / backup", () => {
  test("decks go in for one owner and come back out", async () => {
    const { url } = await testDatabase();
    await admin(url, "users", "add", "owner@example.com", "--admin");
    const source = mkdtempSync(join(tmpdir(), "dh-import-"));
    const files = new FileStore(source);
    await files.put("krenko-goblins", deck("Krenko Goblins", "go wide"));
    await files.put("atraxa", deck("Atraxa"));

    assert.equal((await admin(url, "import-decks", source)).code, 1, "--owner is required");
    assert.match((await admin(url, "import-decks", source, "--owner", "stranger@example.com")).text, /isn't allowlisted/);
    const imported = await admin(url, "import-decks", source, "--owner", "owner@example.com");
    assert.equal(imported.code, 0, imported.text);
    assert.match(imported.text, /2 copied, 0 already there/);
    assert.match((await admin(url, "import-decks", source, "--owner", "owner@example.com")).text, /0 copied, 2 already there/);
    assert.match((await admin(url, "users", "list")).text, /owner@example\.com\s+admin\s+2 decks/);

    const out = join(mkdtempSync(join(tmpdir(), "dh-export-")), "decks");
    assert.equal((await admin(url, "export-decks", "owner@example.com", out)).code, 0);
    assert.equal((await new FileStore(out).get("krenko-goblins"))!.data.notes, "go wide");
    assert.equal(statSync(join(out, "krenko-goblins.json")).mode & 0o777, 0o600, "exported decks are private files");
  });

  test("backup points to pg_dump", async () => {
    const backup = await admin("postgres://unused", "backup", "copy.db");
    assert.equal(backup.code, 1);
    assert.match(backup.text, /pg_dump/);
  });
});

describe("agent usage", () => {
  test("costs follow the list prices, including Haiku's long-prompt tier", () => {
    const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
    close(estimateCost({ model: "claude-sonnet-5-5", input: 1_000_000, output: 1_000_000, cache_read: 0, cache_write: 0 }), 12);
    close(estimateCost({ model: "claude-opus-5-5", input: 0, output: 0, cache_read: 1_000_000, cache_write: 1_000_000 }), 5.2);
    close(estimateCost({ model: "claude-haiku-5-5", input: 100_000, output: 1000, cache_read: 0, cache_write: 0 }), 0.0105);
    close(estimateCost({ model: "claude-haiku-5-5", input: 50_000, output: 1000, cache_read: 50_001, cache_write: 0 }), (50_000 * 0.5 + 1000 * 2.5 + 50_001 * 0.05) / 1e6);
    close(estimateCost({ model: "claude-sonnet-5-5-20261101", input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 }), 2);
    assert.equal(estimateCost({ model: "claude-future-9", input: 1, output: 1, cache_read: 0, cache_write: 0 }), null);
  });

  test("monthly totals per user (UTC months)", async () => {
    const { pool } = await testDatabase();
    await migrateUsageTable(pool);
    await migrateUsageTable(pool); // twice is harmless
    const entry = { kind: "chat" as const, model: "claude-sonnet-5-5", input: 1000, output: 500, cache_read: 2000, cache_write: 0 };
    await recordUsage(pool, "u1", entry, new Date("2026-12-03T10:00:00Z"));
    await recordUsage(pool, "u1", { ...entry, kind: "scan" }, new Date("2026-12-04T10:00:00Z"));
    await recordUsage(pool, "u2", { ...entry, model: "claude-future-9" }, new Date("2026-12-05T10:00:00Z"));
    await recordUsage(pool, "u1", entry, new Date("2026-11-30T23:59:59Z"));
    await recordUsage(pool, "u1", entry, new Date("2027-01-01T00:00:00Z"));
    const rows = await monthlyUsage(pool, "2026-12");
    assert.deepEqual(rows.map((row) => [row.userId, row.calls, row.input, row.output, row.unpriced]), [["u1", 2, 6000, 1000, 0], ["u2", 1, 3000, 500, 1]]);
    assert.ok(Math.abs(rows[0].cost - 2 * (1000 * 2 + 500 * 10 + 2000 * 0.1) / 1e6) < 1e-12);
  });
});

describe("spend limit errors", () => {
  const apiError = (status: number, error: object) => Anthropic.APIError.generate(status, { type: "error", error }, undefined, new Headers());

  test("a reached spend limit or empty balance is shown as 'budget used up'", () => {
    const workspace = apiError(400, { type: "invalid_request_error", message: "You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC." });
    const organization = apiError(400, { type: "invalid_request_error", message: "You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC." });
    const tierCap = apiError(429, { type: "rate_limit_error", message: "You have reached your API usage limits: ...", details: { error_code: "enforced_spend_limit_reached" } });
    const credits = apiError(400, { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." });
    for (const error of [workspace, organization, tierCap, credits]) {
      assert.equal(isBudgetError(error), true, error.message);
      assert.equal(apiErrorMessage(error), BUDGET_USED_UP);
    }
  });

  test("other errors keep their own messages", () => {
    const rateLimit = apiError(429, { type: "rate_limit_error", message: "Number of requests has exceeded your rate limit" });
    const badRequest = apiError(400, { type: "invalid_request_error", message: "max_tokens: too large" });
    assert.equal(isBudgetError(rateLimit), false);
    assert.match(apiErrorMessage(rateLimit)!, /rate limited/);
    assert.equal(isBudgetError(badRequest), false);
    assert.match(apiErrorMessage(badRequest)!, /API error 400/);
    assert.equal(apiErrorMessage(new Error("bug")), null);
  });
});
