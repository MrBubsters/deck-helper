/**
 * Server administration from the command line (`dh-web <command>`), for a hosted deck-helper with accounts.
 * Every command works on the PostgreSQL database in DECKHELPER_DATABASE_URL (or --db). Run them where the server's
 * environment file is readable, e.g. `sudo -u deckhelper ...` (see docs/DEPLOYMENT.md).
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { FileStore, copyStore, redactUrl } from "@deck-helper/core";
import {
  PostgresStore, claimUnownedDecks, createPool, deckCountsByOwner, deleteOwnerDecks, migrateDecks, type Pool,
} from "@deck-helper/store-postgres";
import { AccountError, openAccounts, type Accounts } from "./accounts.ts";
import { migrateUsageTable, monthlyUsage } from "./usage.ts";

export const ADMIN_USAGE = `server commands (database in DECKHELPER_DATABASE_URL, or --db <postgres://...>):
  dh-web users list                               allowlisted emails, roles, deck counts, last seen
  dh-web users add <email> [--admin]              allow someone to log in (creates their account)
  dh-web users remove <email> [--delete-decks]    remove access and end their sessions (refused while they have
                                                  decks, unless --delete-decks; export them first to keep them)
  dh-web users role <email> admin|member          change a role (ends their sessions)
  dh-web users claim-decks <email>                give the decks with no owner (moved in before accounts existed)
                                                  to this account; a deck whose name they already use stays put
  dh-web usage [--month 2026-12]                  agent tokens and estimated cost per user
  dh-web import-decks <dir> --owner <email> [--overwrite]   copy JSON deck files (and covers/) into the database
  dh-web export-decks <email> <dir> [--overwrite] copy someone's decks out as JSON files
backups: pg_dump the database (see docs/DATABASE.md)`;

export const ADMIN_COMMANDS = new Set(["users", "usage", "import-decks", "export-decks", "backup"]);

class UsageError extends Error {}

/**
 * The accounts API for admin commands. They never sign or check a session cookie, so a throwaway secret is fine:
 * the real one stays in the root-only environment file that only the service reads.
 */
const adminAccounts = (pool: Pool): Promise<Accounts> =>
  openAccounts({ pool, secret: randomBytes(32).toString("base64url"), baseURL: "http://localhost", deliverCode: () => {} });

async function owner(accounts: Accounts, email: string | undefined) {
  if (!email) throw new UsageError("give an email address");
  const user = await accounts.findUser(email);
  if (!user) throw new UsageError(`${email} isn't allowlisted (dh-web users add ${email})`);
  return user;
}

function printTransfer(result: Awaited<ReturnType<typeof copyStore>>, direction: string): void {
  console.log(`${direction}: ${result.copied.length} copied, ${result.skipped.length} already there (kept), ${result.failed.length} failed`);
  if (result.skipped.length) console.log(`  kept: ${result.skipped.join(", ")} (use --overwrite to replace them)`);
  for (const failure of result.failed) console.log(`  failed: ${failure.slug}: ${failure.error}`);
}

/** Runs one admin command. Returns the process exit code. */
export async function runAdmin(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      admin: { type: "boolean", default: false },
      "delete-decks": { type: "boolean", default: false },
      owner: { type: "string" },
      overwrite: { type: "boolean", default: false },
      month: { type: "string" },
    },
  });
  const [command, ...args] = positionals;
  let pool: Pool | undefined;
  try {
    if (command === "backup")
      throw new UsageError("accounts and decks are in PostgreSQL now: back them up with pg_dump (see docs/DATABASE.md)");
    const url = values.db ?? process.env.DECKHELPER_DATABASE_URL?.trim();
    if (!url) throw new UsageError("set DECKHELPER_DATABASE_URL (or pass --db postgres://...)");
    pool = createPool(url, { max: 2 });
    try {
      await migrateDecks(pool);
      await migrateUsageTable(pool);
    } catch (e) {
      throw new UsageError(`couldn't open the database at ${redactUrl(url)}: ${(e as Error).message}`);
    }
    const accounts = await adminAccounts(pool);
    switch (command) {
      case "users": {
        const [action, email, role] = args;
        if (action === "list" || action === undefined) {
          const decks = await deckCountsByOwner(pool);
          const users = await accounts.listUsers();
          if (!users.length) console.log("No one is allowlisted yet. Start with: dh-web users add you@example.com --admin");
          for (const user of users)
            console.log(`${user.email.padEnd(36)} ${user.role.padEnd(7)} ${String(decks.get(user.id) ?? 0).padStart(4)} decks   last seen ${user.lastSeen?.slice(0, 16).replace("T", " ") ?? "never"}`);
          const unowned = decks.get("") ?? 0;
          if (unowned) console.log(`(${unowned} decks have no owner: give them to an account with dh-web users claim-decks <email>)`);
        } else if (action === "add") {
          const user = await accounts.addUser(email ?? "", values.admin ? "admin" : "member");
          console.log(`added ${user.email} (${user.role}). They can log in with an emailed code now; tell them the address of the site.`);
        } else if (action === "remove") {
          // Decks belong to the account's id, which a re-added email doesn't get back: never leave them orphaned.
          const user = await owner(accounts, email);
          const decks = (await deckCountsByOwner(pool)).get(user.id) ?? 0;
          if (decks && !values["delete-decks"])
            throw new UsageError(`${user.email} has ${decks} decks. Save them first if wanted (dh-web export-decks ${user.email} <dir>), then remove with --delete-decks.`);
          await accounts.removeUser(user.email);
          const deleted = await deleteOwnerDecks(pool, user.id);
          console.log(`removed ${user.email} and ended their sessions${deleted ? `; deleted ${deleted} decks` : ""}.`);
        } else if (action === "role") {
          if (role !== "admin" && role !== "member") throw new UsageError("the role is admin or member");
          const user = await accounts.setRole(email ?? "", role);
          console.log(`${user.email} is now ${user.role}; their sessions ended, so they log in again.`);
        } else if (action === "claim-decks") {
          const user = await owner(accounts, email);
          const { claimed, kept } = await claimUnownedDecks(pool, user.id);
          console.log(`gave ${claimed.length} decks to ${user.email}${claimed.length ? `: ${claimed.join(", ")}` : ""}`);
          if (kept.length) console.log(`  still unowned (${user.email} already has a deck by that name): ${kept.join(", ")}`);
        } else throw new UsageError(`unknown users action '${action}'`);
        return 0;
      }
      case "usage": {
        const month = values.month ?? new Date().toISOString().slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(month)) throw new UsageError("--month is YYYY-MM");
        const emails = new Map((await accounts.listUsers()).map((user) => [user.id, user.email]));
        const rows = await monthlyUsage(pool, month);
        if (!rows.length) console.log(`No agent use in ${month}.`);
        let total = 0;
        for (const row of rows) {
          total += row.cost;
          console.log(
            `${(emails.get(row.userId) ?? `(removed) ${row.userId}`).padEnd(36)} ${String(row.calls).padStart(5)} API calls ` +
              `${String(row.input + row.output).padStart(11)} tokens  ~$${row.cost.toFixed(2)}${row.unpriced ? `  (+${row.unpriced} calls to models without a known price)` : ""}`,
          );
        }
        if (rows.length) console.log(`total ~$${total.toFixed(2)} in ${month} (estimate; the Anthropic Console has the exact figure and the cap)`);
        return 0;
      }
      case "import-decks": {
        const [dir] = args;
        if (!dir) throw new UsageError("give the folder that holds the deck .json files");
        if (!existsSync(dir)) throw new UsageError(`no folder ${dir}`);
        const user = await owner(accounts, values.owner);
        const result = await copyStore(new FileStore(resolve(dir)), PostgresStore.forPool(pool, user.id), { overwrite: values.overwrite });
        printTransfer(result, `into ${user.email}'s decks`);
        return result.failed.length ? 1 : 0;
      }
      case "export-decks": {
        const [email, dir] = args;
        if (!dir) throw new UsageError("give an email and a folder: dh-web export-decks <email> <dir>");
        const user = await owner(accounts, email);
        process.umask(0o077); // someone's private decks: the files, like the folder, readable only by this account
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const result = await copyStore(PostgresStore.forPool(pool, user.id), new FileStore(resolve(dir)), { overwrite: values.overwrite });
        printTransfer(result, `${user.email}'s decks out to ${dir}`);
        return result.failed.length ? 1 : 0;
      }
      default:
        throw new UsageError(`unknown command '${command}'`);
    }
  } catch (error) {
    if (error instanceof UsageError || error instanceof AccountError) {
      console.error(`dh-web: ${error.message}`);
      if (error instanceof UsageError) console.error(`\n${ADMIN_USAGE}`);
      return 1;
    }
    throw error;
  } finally {
    await pool?.end();
  }
}
