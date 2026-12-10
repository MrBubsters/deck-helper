/**
 * Accounts for a hosted deck-helper: invite-only email-code login, built on better-auth (see
 * docs/design/multi-user.md).
 *
 * - **The allowlist is the user table.** Only `dh-web users add` creates accounts. better-auth's email-OTP plugin
 *   runs with disableSignUp, so an unknown email gets the same answer as a known one, no email is sent, and no
 *   account is made.
 * - **Codes:** 6 digits, stored hashed, valid for 10 minutes, 3 tries per code.
 * - **Sessions:** better-auth's signed session cookie (`__Secure-better-auth.session_token`: HttpOnly, Secure,
 *   SameSite=Strict), checked against the database on every request. Removing a user ends their sessions at once.
 * - **None of better-auth's HTTP endpoints is mounted.** The server-rendered login page (auth.ts) calls these
 *   functions directly, so password reset, change email, update user and the like are simply unreachable.
 */

import type { DatabaseSync } from "node:sqlite";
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
  db: DatabaseSync;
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

function authOptions(options: AccountsOptions) {
  return {
    database: options.db,
    secret: options.secret,
    baseURL: options.baseURL,
    trustedOrigins: [options.baseURL],
    telemetry: { enabled: false },
    session: {
      expiresIn: (options.sessionDays ?? 14) * 24 * 3600,
      updateAge: 24 * 3600, // extend an active session at most once a day
    },
    advanced: {
      useSecureCookies: true,
      defaultCookieAttributes: { sameSite: "strict" as const, httpOnly: true, secure: true },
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
        otpLength: 6,
        async sendVerificationOTP({ email, otp, type }) {
          if (type === "sign-in") options.deliverCode(email, otp);
        },
      }),
    ],
  };
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class AccountError extends Error {
  override name = "AccountError";
}

export type SignInResult = { ok: true; setCookies: string[]; user: AccountUser } | { ok: false; reason: "invalid" | "too_many_tries" };

/** Creates the account tables if needed and returns the accounts API. */
export async function openAccounts(options: AccountsOptions) {
  if (options.secret.length < 32) throw new AccountError("BETTER_AUTH_SECRET must be at least 32 characters (use `openssl rand -base64 32`)");
  const config = authOptions(options);
  const { runMigrations } = await getMigrations(config);
  await runMigrations();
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
      if (!EMAIL.test(normalized) || !/^\d{6}$/.test(code)) return { ok: false, reason: "invalid" };
      try {
        const result = await auth.api.signInEmailOTP({ body: { email: normalized, otp: code }, returnHeaders: true });
        return { ok: true, setCookies: result.headers.getSetCookie(), user: toUser(result.response.user) };
      } catch (error) {
        const code = (error as { body?: { code?: string } }).body?.code;
        return { ok: false, reason: code === "TOO_MANY_ATTEMPTS" ? "too_many_tries" : "invalid" };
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

    /** Ends the request's session. Returns the Set-Cookie headers that clear the cookie. */
    async signOut(headers: Headers): Promise<string[]> {
      try {
        const result = await auth.api.signOut({ headers, returnHeaders: true });
        return result.headers.getSetCookie();
      } catch {
        return [];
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

    /** Removes the account and ends every session it has. Its decks stay unless the caller deletes them. */
    async removeUser(email: string): Promise<AccountUser> {
      const user = await findUser(email);
      if (!user) throw new AccountError(`${normalizeEmail(email)} isn't allowed`);
      await context.internalAdapter.deleteUserSessions(user.id);
      await context.internalAdapter.deleteUser(user.id);
      return user;
    },

    listUsers(): (AccountUser & { lastSeen: string | null })[] {
      const rows = options.db
        .prepare(
          `SELECT u.id, u.email, u.role, max(s.updatedAt) AS lastSeen
           FROM user u LEFT JOIN session s ON s.userId = u.id GROUP BY u.id ORDER BY u.email`,
        )
        .all() as { id: string; email: string; role: string; lastSeen: string | number | null }[];
      return rows.map((row) => ({
        ...toUser(row),
        lastSeen: row.lastSeen === null ? null : new Date(row.lastSeen).toISOString(),
      }));
    },
  };
}

export type Accounts = Awaited<ReturnType<typeof openAccounts>>;
