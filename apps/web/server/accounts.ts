/**
 * Accounts for a hosted deck-helper: invite-only email-code login, built on better-auth (see
 * docs/design/multi-user.md).
 *
 * - **The allowlist is the user table.** Only `dh-web users add` creates accounts. better-auth's email-OTP plugin
 *   runs with disableSignUp, so an unknown email gets the same answer as a known one, no email is sent, and no
 *   account is made.
 * - **Codes:** 8 digits, stored hashed, valid for 10 minutes, 3 tries per code (auth.ts adds limits per email).
 * - **Sessions:** better-auth's signed session cookie, named `__Host-deck-helper.session_token` (HttpOnly, Secure,
 *   SameSite=Strict, Path=/, no Domain): the `__Host-` prefix makes browsers refuse such a cookie from a sibling
 *   subdomain. It is checked against the database on every request. Removing a user ends their sessions at once.
 * - **Secret:** passed explicitly (as `secrets`), so no BETTER_AUTH_SECRET(S) environment variable can replace it.
 * - **None of better-auth's HTTP endpoints is mounted.** The server-rendered login page (auth.ts) calls these
 *   functions directly, so password reset, change email, update user and the like are simply unreachable.
 */

import { AccountHasDecks, removeAccount, withSchemaLock, type Pool } from "@deck-helper/store-postgres";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { emailOTP } from "better-auth/plugins";

export type Role = "admin" | "member";

export interface AccountUser {
  id: string;
  email: string;
  role: Role;
}

export interface AccountsOptions {
  /** The PostgreSQL pool shared with the deck store (better-auth makes its user/session/verification tables). */
  pool: Pool;
  /** Signs session cookies. At least 32 random characters (`openssl rand -base64 32`). */
  secret: string;
  /** The site's public address, e.g. https://deck.example.com. */
  baseURL: string;
  /** Delivers a login code. Must not wait for the email to go out (see sendCode). */
  deliverCode: (email: string, code: string) => void;
  sessionDays?: number;
}

export const CODE_TTL_SECONDS = 600;
export const CODE_TRIES = 3;
/** 8 digits: 100 million codes, so the per-email limits in auth.ts leave a guesser no real chance. */
export const CODE_LENGTH = 8;
export const SESSION_COOKIE = "__Host-deck-helper.session_token";

function authOptions(options: AccountsOptions) {
  return {
    database: options.pool,
    // `secrets` (not `secret`) so a BETTER_AUTH_SECRETS environment variable can't take its place
    secrets: [{ version: 1, value: options.secret }],
    baseURL: options.baseURL,
    trustedOrigins: [options.baseURL],
    telemetry: { enabled: false },
    session: {
      expiresIn: (options.sessionDays ?? 14) * 24 * 3600,
      updateAge: 24 * 3600, // extend an active session at most once a day
    },
    advanced: {
      // better-auth's automatic prefix is "__Secure-"; the name below carries the stricter "__Host-" instead, and the
      // attributes keep the cookie Secure, on Path=/ and without a Domain, as browsers require for that prefix.
      useSecureCookies: false,
      cookies: { session_token: { name: SESSION_COOKIE } },
      defaultCookieAttributes: { sameSite: "strict" as const, httpOnly: true, secure: true, path: "/" },
    },
    user: {
      additionalFields: {
        // input: false: no request can set it; only the server command line does
        role: { type: "string" as const, required: false, defaultValue: "member", input: false },
      },
    },
    plugins: [
      emailOTP({
        disableSignUp: true,
        storeOTP: "hashed",
        expiresIn: CODE_TTL_SECONDS,
        allowedAttempts: CODE_TRIES,
        otpLength: CODE_LENGTH,
        async sendVerificationOTP({ email, otp, type }) {
          if (type === "sign-in") options.deliverCode(email, otp);
        },
      }),
    ],
  };
}

/**
 * The session token in a request's cookie, unverified: the cookie is `<token>.<signature>`. Deleting by an unverified
 * token is safe: only someone who already has a session's token can name it.
 */
function sessionToken(headers: Headers): string | null {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name !== SESSION_COOKIE) continue;
    let raw: string;
    try {
      raw = decodeURIComponent(value.join("="));
    } catch {
      return null;
    }
    const dot = raw.lastIndexOf(".");
    return dot > 0 ? raw.slice(0, dot) : null;
  }
  return null;
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class AccountError extends Error {
  override name = "AccountError";
}

/**
 * A failed sign-in has one outcome only. better-auth says "too many attempts" after the 3rd wrong code, but only for
 * an email that has a code, which would tell an observer the email is allowlisted.
 */
export type SignInResult = { ok: true; setCookies: string[]; user: AccountUser } | { ok: false };

/** Creates the account tables if needed and returns the accounts API. */
export async function openAccounts(options: AccountsOptions) {
  if (options.secret.length < 32) throw new AccountError("DECKHELPER_AUTH_SECRET must be at least 32 characters (use `openssl rand -base64 32`)");
  const config = authOptions(options);
  // better-auth works out which tables are missing, then makes them: under the schema lock, so two sites starting
  // together against a fresh database don't both try to create them
  await withSchemaLock(options.pool, async (lockedPool) => {
    const { runMigrations } = await getMigrations({ ...config, database: lockedPool });
    await runMigrations();
  });
  const auth = betterAuth(config);
  const context = await auth.$context;
  const toUser = (user: { id: string; email: string; role?: unknown }): AccountUser => ({
    id: user.id,
    email: user.email,
    role: user.role === "admin" ? "admin" : "member",
  });
  const findUser = async (email: string): Promise<AccountUser | null> => {
    const found = await context.internalAdapter.findUserByEmail(normalizeEmail(email));
    return found ? toUser(found.user) : null;
  };

  return {
    findUser,

    /**
     * Asks for a login code. Always resolves the same way, whether or not the email is allowlisted, so the
     * response says nothing about who has access.
     */
    async sendCode(email: string): Promise<void> {
      const normalized = normalizeEmail(email);
      if (!EMAIL.test(normalized) || normalized.length > 254) return;
      try {
        await auth.api.sendVerificationOTP({ body: { email: normalized, type: "sign-in" } });
      } catch (error) {
        console.error(`deck-helper: couldn't create a login code: ${(error as Error).message}`);
      }
    },

    async signIn(email: string, code: string): Promise<SignInResult> {
      const normalized = normalizeEmail(email);
      if (!EMAIL.test(normalized) || code.length !== CODE_LENGTH || !/^\d+$/.test(code)) return { ok: false };
      try {
        const result = await auth.api.signInEmailOTP({ body: { email: normalized, otp: code }, returnHeaders: true });
        return { ok: true, setCookies: result.headers.getSetCookie(), user: toUser(result.response.user) };
      } catch {
        return { ok: false };
      }
    },

    /**
     * The signed-in user for a request's cookies, or null. setCookies renews the cookie when better-auth extended
     * the session (at most once a day), so an active user stays logged in.
     */
    async userFor(headers: Headers): Promise<{ user: AccountUser; setCookies: string[] } | null> {
      if (!headers.get("cookie")) return null;
      try {
        const result = await auth.api.getSession({ headers, returnHeaders: true });
        return result.response ? { user: toUser(result.response.user), setCookies: result.headers.getSetCookie() } : null;
      } catch {
        return null;
      }
    },

    /**
     * Ends the request's session. setCookies always expires the cookie in this browser; `revoked` says whether the
     * server ended the session too (false when the database failed, so the caller can say so). better-auth's own
     * signOut logs a failed delete and reports success, so the session row is deleted here instead.
     */
    async signOut(headers: Headers): Promise<{ revoked: boolean; setCookies: string[] }> {
      const setCookies = [`${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`];
      const token = sessionToken(headers);
      if (!token) return { revoked: true, setCookies }; // no session to end
      try {
        await options.pool.query(`DELETE FROM "session" WHERE token = $1`, [token]);
        return { revoked: true, setCookies };
      } catch (error) {
        console.error(`deck-helper: couldn't end a session at logout: ${(error as Error).message}`);
        return { revoked: false, setCookies };
      }
    },

    // ---------------- admin (server command line) ----------------

    async addUser(email: string, role: Role = "member"): Promise<AccountUser> {
      const normalized = normalizeEmail(email);
      if (!EMAIL.test(normalized)) throw new AccountError(`'${email}' isn't an email address`);
      if (await context.internalAdapter.findUserByEmail(normalized)) throw new AccountError(`${normalized} is already allowed`);
      const user = await context.internalAdapter.createUser({ email: normalized, name: normalized, emailVerified: false, role }, { method: "admin" });
      return toUser(user);
    },

    async setRole(email: string, role: Role): Promise<AccountUser> {
      const user = await findUser(email);
      if (!user) throw new AccountError(`${normalizeEmail(email)} isn't allowed`);
      await context.internalAdapter.updateUser(user.id, { role });
      await context.internalAdapter.deleteUserSessions(user.id); // a role change takes effect at the next login
      return { ...user, role };
    },

    /**
     * Removes the account and ends every session it has, in one transaction with its decks (removeAccount). Refused
     * while it has decks, unless `deleteDecks`: decks belong to the account's id, which a re-added email doesn't get
     * back, so they are never left behind.
     */
    async removeUser(email: string, opts: { deleteDecks?: boolean } = {}): Promise<AccountUser & { deletedDecks: number }> {
      const user = await findUser(email);
      const missing = () => new AccountError(`${normalizeEmail(email)} isn't allowed`);
      if (!user) throw missing();
      try {
        const deletedDecks = await removeAccount(options.pool, user.id, opts);
        if (deletedDecks === null) throw missing();
        return { ...user, deletedDecks };
      } catch (error) {
        if (!(error instanceof AccountHasDecks)) throw error;
        throw new AccountError(
          `${user.email} has ${error.decks} decks. Save them first if wanted (dh-web export-decks ${user.email} <dir>), then remove with --delete-decks.`,
        );
      }
    },

    async listUsers(): Promise<(AccountUser & { lastSeen: string | null })[]> {
      // better-auth's tables: "user" is a reserved word and its columns are camelCase, so every name is quoted
      const { rows } = await options.pool.query<{ id: string; email: string; role: string; lastSeen: Date | null }>(
        `SELECT u.id, u.email, u.role, max(s."updatedAt") AS "lastSeen"
         FROM "user" u LEFT JOIN "session" s ON s."userId" = u.id GROUP BY u.id ORDER BY u.email`,
      );
      return rows.map((row) => ({
        ...toUser(row),
        lastSeen: row.lastSeen === null ? null : new Date(row.lastSeen).toISOString(),
      }));
    },
  };
}

export type Accounts = Awaited<ReturnType<typeof openAccounts>>;
