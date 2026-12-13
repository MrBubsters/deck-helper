/**
 * Paths and settings.
 *
 * Resolution order: environment variable -> .env files -> per-user XDG defaults.
 *
 *   decks   $DECKHELPER_DECKS_DIR   default $XDG_DATA_HOME/deck-helper/decks   (~/.local/share/deck-helper/decks)
 *   cache   $DECKHELPER_CACHE_DIR   default $XDG_CACHE_HOME/deck-helper        (~/.cache/deck-helper)
 *   config  $DECKHELPER_CONFIG_DIR  default $XDG_CONFIG_HOME/deck-helper       (~/.config/deck-helper)
 *   store   $DECKHELPER_DATABASE_URL  postgres://... keeps decks in PostgreSQL instead of the decks dir (store.ts)
 *   owner   $DECKHELPER_OWNER         whose decks (an account's email) once the database has accounts
 *
 * .env files are read from the repo root (when running from a checkout) and from the config dir;
 * variables already set in the environment win. Values are read on every access so tests (and a
 * long-running server) can change them.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const env = (k: string): string | undefined => {
  const v = process.env[k];
  return v === undefined || v === "" ? undefined : v;
};
const xdg = (k: string, fallback: string): string => env(k) ?? join(homedir(), fallback);

function loadDotenv(path: string): void {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    const key = line.slice(0, i).trim();
    // strip a trailing " # comment" and surrounding quotes, like the .env.example lines
    const val = line.slice(i + 1).replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

export const configDir = (): string => env("DECKHELPER_CONFIG_DIR") ?? join(xdg("XDG_CONFIG_HOME", ".config"), "deck-helper");

loadDotenv(join(REPO_ROOT, ".env"));
loadDotenv(join(configDir(), ".env"));

const int = (k: string, d: number): number => {
  const v = env(k);
  return v === undefined || Number.isNaN(Number(v)) ? d : Number(v);
};

export const config = {
  get decksDir() { return env("DECKHELPER_DECKS_DIR") ?? join(xdg("XDG_DATA_HOME", ".local/share"), "deck-helper", "decks"); },
  /** Keep decks in PostgreSQL instead of decksDir (store.ts), e.g. one database shared by a prod and a dev site. */
  get databaseUrl() { return env("DECKHELPER_DATABASE_URL"); },
  /**
   * Whose decks the CLI, the MCP server and a local dh-web use in a database that has accounts (an account's email).
   * The hosted web app ignores it: there each signed-in user works on their own decks.
   */
  get owner() { return env("DECKHELPER_OWNER"); },
  get cacheDir() { return env("DECKHELPER_CACHE_DIR") ?? join(xdg("XDG_CACHE_HOME", ".cache"), "deck-helper"); },
  get configDir() { return configDir(); },
  /** Identify ourselves honestly; Scryfall requires a User-Agent and Accept header. */
  get userAgent() { return env("DECKHELPER_USER_AGENT") ?? "deck-helper/0.3 (https://github.com/MrBubsters/deck-helper)"; },
  /** Moxfield has no public API; it grants approved User-Agents on request. Without one, use text import/export. */
  get moxfieldUserAgent() { return env("MOXFIELD_USER_AGENT") ?? ""; },
  get moxfieldUsername() { return env("MOXFIELD_USERNAME") ?? ""; },
  // cache lifetimes, seconds
  get ttlScryfall() { return int("DECKHELPER_TTL_SCRYFALL", 7 * 24 * 3600); },
  get ttlEdhrec() { return int("DECKHELPER_TTL_EDHREC", 24 * 3600); },
  get ttlMoxfield() { return int("DECKHELPER_TTL_MOXFIELD", 0); },
  get ttlArchidekt() { return int("DECKHELPER_TTL_ARCHIDEKT", 0); },
  get ttlSpellbook() { return int("DECKHELPER_TTL_SPELLBOOK", 24 * 3600); },
};

/** Deck JSON schema version, written into every deck file. */
export const DECK_SCHEMA = 1;

/**
 * `postgres://user:secret@host/db` -> `postgres://user@host/db`, for anything shown or returned. Credentials in the
 * query string (`?password=...`, which the postgres driver also reads, `?sslpassword=...`) are removed too.
 */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    u.password = "";
    for (const key of [...u.searchParams.keys()]) if (/pass|secret|token/i.test(key)) u.searchParams.delete(key);
    return u.toString();
  } catch {
    return "(database URL)";
  }
}

export function paths() {
  const db = config.databaseUrl;
  return {
    /** Where decks are kept: "files" (decks_dir) or "postgres" (database, password removed). */
    deck_store: db ? "postgres" : "files",
    database: db ? redactUrl(db) : null,
    owner: db ? (config.owner ?? null) : null,
    decks_dir: config.decksDir,
    cache_dir: config.cacheDir,
    config_dir: config.configDir,
    env_files: [join(REPO_ROOT, ".env"), join(config.configDir, ".env")].filter(existsSync),
  };
}
