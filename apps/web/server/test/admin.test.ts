import assert from "node:assert/strict";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { Deck, FileDeckStore, SqliteDeckStore, openDeckDatabase } from "@deck-helper/core";
import { openAccounts } from "../accounts.ts";
import { runAdmin } from "../admin.ts";
import { BUDGET_USED_UP, apiErrorMessage, isBudgetError } from "../agent.ts";
import { estimateCost, migrateUsageTable, monthlyUsage, recordUsage } from "../usage.ts";

const quiet = { log: console.log, error: console.error };
let output: string[] = [];
before(() => {
  console.log = (...args: unknown[]) => void output.push(args.join(" "));
  console.error = (...args: unknown[]) => void output.push(args.join(" "));
});
after(() => Object.assign(console, quiet));

function freshDatabase(): string {
  return join(mkdtempSync(join(tmpdir(), "dh-admin-")), "deck-helper.db");
}

async function admin(db: string, ...args: string[]): Promise<{ code: number; text: string }> {
  output = [];
  const code = await runAdmin([...args, "--db", db]);
  return { code, text: output.join("\n") };
}

describe("dh-web users", () => {
  test("add, list, role, and remove (which refuses while someone has decks)", async () => {
    const db = freshDatabase();
    assert.equal((await admin(db, "users", "add", "Owner@Example.com", "--admin")).code, 0);
    assert.equal((await admin(db, "users", "add", "friend@example.com")).code, 0);
    assert.match((await admin(db, "users", "add", "friend@example.com")).text, /already allowed/);
    assert.match((await admin(db, "users", "add", "not-an-email")).text, /isn't an email/);

    const list = (await admin(db, "users", "list")).text;
    assert.match(list, /owner@example\.com\s+admin/);
    assert.match(list, /friend@example\.com\s+member\s+0 decks/);

    assert.equal((await admin(db, "users", "role", "friend@example.com", "admin")).code, 0);
    assert.match((await admin(db, "users", "list")).text, /friend@example\.com\s+admin/);
    assert.equal((await admin(db, "users", "role", "friend@example.com", "root")).code, 1);

    const handle = openDeckDatabase(db);
    const accounts = await openAccounts({ db: handle, secret: "x".repeat(40), baseURL: "http://localhost", deliverCode: () => {} });
    new SqliteDeckStore(handle, (await accounts.findUser("friend@example.com"))!.id).save(new Deck({ name: "Kept" }));
    handle.close();

    const refused = await admin(db, "users", "remove", "friend@example.com");
    assert.equal(refused.code, 1);
    assert.match(refused.text, /has 1 decks/);
    assert.match((await admin(db, "users", "list")).text, /friend@example\.com/, "still there after the refusal");
    const removed = await admin(db, "users", "remove", "friend@example.com", "--delete-decks");
    assert.equal(removed.code, 0);
    assert.match(removed.text, /deleted 1 decks/);
    assert.doesNotMatch((await admin(db, "users", "list")).text, /friend@example\.com/);
    assert.equal((await admin(db, "users", "remove", "nobody@example.com")).code, 1);
  });

  test("needs a database", async () => {
    const previous = process.env.DECKHELPER_DATABASE;
    delete process.env.DECKHELPER_DATABASE;
    output = [];
    assert.equal(await runAdmin(["users", "list"]), 1);
    assert.match(output.join("\n"), /DECKHELPER_DATABASE/);
    if (previous !== undefined) process.env.DECKHELPER_DATABASE = previous;
  });
});

describe("dh-web import-decks / export-decks / backup", () => {
  test("decks go in for one owner, come back out, and a backup is private", async () => {
    const db = freshDatabase();
    await admin(db, "users", "add", "owner@example.com", "--admin");
    const source = mkdtempSync(join(tmpdir(), "dh-import-"));
    const files = new FileDeckStore(source);
    files.save(new Deck({ name: "Krenko Goblins", notes: "go wide" }));
    files.save(new Deck({ name: "Atraxa" }));

    assert.equal((await admin(db, "import-decks", source)).code, 1, "--owner is required");
    assert.match((await admin(db, "import-decks", source, "--owner", "stranger@example.com")).text, /isn't allowlisted/);
    const imported = await admin(db, "import-decks", source, "--owner", "owner@example.com");
    assert.equal(imported.code, 0, imported.text);
    assert.match(imported.text, /2 copied, 0 already there/);
    assert.match((await admin(db, "import-decks", source, "--owner", "owner@example.com")).text, /0 copied, 2 already there/);
    assert.match((await admin(db, "users", "list")).text, /owner@example\.com\s+admin\s+2 decks/);

    const out = join(mkdtempSync(join(tmpdir(), "dh-export-")), "decks");
    assert.equal((await admin(db, "export-decks", "owner@example.com", out)).code, 0);
    assert.equal(new FileDeckStore(out).load("krenko-goblins").notes, "go wide");
    assert.equal(statSync(join(out, "krenko-goblins.json")).mode & 0o777, 0o600, "exported decks are private files");

    const backup = join(mkdtempSync(join(tmpdir(), "dh-backup-")), "copy.db");
    assert.equal((await admin(db, "backup", backup)).code, 0);
    assert.equal(statSync(backup).mode & 0o777, 0o600);
    const copy = new DatabaseSync(backup, { readOnly: true });
    assert.equal((copy.prepare("SELECT count(*) AS n FROM deck").get() as { n: number }).n, 2);
    copy.close();
    assert.equal((await admin(db, "backup", backup)).code, 1, "never overwrites a backup");
    assert.ok(existsSync(backup));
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

  test("monthly totals per user", () => {
    const db = openDeckDatabase(freshDatabase());
    migrateUsageTable(db);
    migrateUsageTable(db); // twice is harmless
    const entry = { kind: "chat" as const, model: "claude-sonnet-5-5", input: 1000, output: 500, cache_read: 2000, cache_write: 0 };
    recordUsage(db, "u1", entry, new Date("2026-12-03T10:00:00Z"));
    recordUsage(db, "u1", { ...entry, kind: "scan" }, new Date("2026-12-04T10:00:00Z"));
    recordUsage(db, "u2", { ...entry, model: "claude-future-9" }, new Date("2026-12-05T10:00:00Z"));
    recordUsage(db, "u1", entry, new Date("2026-11-30T23:59:59Z"));
    const rows = monthlyUsage(db, "2026-12");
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
