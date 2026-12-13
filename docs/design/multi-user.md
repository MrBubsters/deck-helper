# Design: invite-only accounts for deck-helper

Status: **implemented** (see Progress and "Where the build differs" at the end). Branch `feat/web-auth` (PR #43, which this extends).

> **Revised (2026-12): PostgreSQL instead of SQLite.** After PR #45 put decks in a shared PostgreSQL database (so a
> prod and a dev site edit the same decks), hosted mode moved there too. Where this document says SQLite, read:
> - One PostgreSQL database (`DECKHELPER_DATABASE_URL`) holds accounts, sessions, verification codes (better-auth on a
>   `pg` Pool), agent usage, and decks and covers keyed by `(owner_id, slug)`. `DECKHELPER_DATABASE` is gone; hosted
>   mode is on when `DECKHELPER_AUTH_SECRET` is set. One pool per process serves all of them.
> - The deck store is `PostgresStore` in `packages/store-postgres` (async and versioned, as in #45), opened per owner.
>   Decks from before accounts existed have owner `''`; `dh-web users claim-decks <email>` gives them to an account.
> - The CLI, MCP server and a no-login `dh-web` pick the account with `DECKHELPER_OWNER=<email>`, and refuse to open
>   a database that has accounts without one (this replaces the `DECKHELPER_USER` idea below).
> - `dh-web backup` (`VACUUM INTO`) is replaced by `pg_dump` (docs/DATABASE.md, docs/DEPLOYMENT.md).
> - Request scoping (`withStore`, no default store on a hosted server) and every isolation check are unchanged; the
>   isolation tests run against real Postgres (PGlite).

## Goal

Let a small set of invited people use the hosted deck-helper. Each person sees and edits only their own decks.
They log in with a one-time code sent to an email address the owner has allowlisted. The in-app agent runs on one
shared Anthropic key, capped at $20 a month in total.

### Decisions already made

| Question | Decision |
|---|---|
| What does a user see? | Only their own decks. No sharing for now. |
| Who can log in? | Invite only: emails the owner has added. No sign-up page. |
| How do they prove the email is theirs? | A one-time code emailed to them. No passwords. |
| Agent cost | One shared key. **$20 a month in total**, enforced by the Anthropic workspace spend limit. No per-user caps. |
| Storage | A database (SQLite) on the server, kept across restarts. |
| PR #43 | Held; this work lands in the same PR. |

### Not in scope (yet)

Sharing decks between users, public sign-up, passwords, social login, per-user agent budgets, and an admin web page.
Allowlist management is done from the server's command line. The data model leaves room for sharing later (see the end).

## How it works for a user

1. You add `friend@example.com` on the server: `dh-web users add friend@example.com`.
2. They open the site, type their email, and receive a 6-digit code (valid 10 minutes, 5 tries).
3. They enter it and land on their own, initially empty, deck list. Sessions last 14 days and survive restarts.
4. They build decks, import from Archidekt or text, and use the agent, like you do today.
5. `dh-web users remove friend@example.com` logs them out everywhere at once. Their decks are kept until you delete them
   (`--delete-decks`).

An email that isn't on the list gets the same "check your inbox" screen, but no email is sent and no account is
made, so the login page doesn't reveal who has access.

## Architecture

### Two storage modes, one service layer

Today every deck operation goes through `Deck.load` / `Deck.save` / `Deck.listAll` (`packages/core/src/deck.ts`), the
covers folder, and about 25 `save()` calls in `service.ts`. That code moves behind one interface:

```ts
interface DeckStore {
  list(): DeckSummary[];
  load(ref: string): Deck;          // slug, or unique partial slug, within this store only
  save(deck: Deck): void;
  delete(slug: string): void;
  exists(slug: string): boolean;
  readCover / writeCover / deleteCover / copyCover;
}
```

- **`FileDeckStore`:** today's behaviour (JSON files in `DECKHELPER_DECKS_DIR`). The local CLI, the MCP server and
  local `dh-web` keep using it unchanged.
- **`SqliteDeckStore(ownerId)`:** one user's decks in the database. It is constructed with an owner, and **every
  query includes `owner_id = ?`**. No method can reach another owner's rows.

Service functions get the current store from a request context (`AsyncLocalStorage`):
- **Server:** the login gate looks up the session's user, then runs the request inside `withStore(new SqliteDeckStore(user.id), ...)`.
  Agent tool calls made during that request inherit the same store.
- **Fails closed:** in database mode, asking for the store outside a user context throws an error instead of returning
  some default store. A forgotten context becomes an error, never another user's data.
- **Why a context instead of a parameter:** it changes far fewer lines than threading a `store` argument through 41
  service functions and every tool. The fail-closed rule is what makes it safe.

### Database

One SQLite file, `/var/lib/deck-helper/deck-helper.db`, in WAL mode, opened with Node's built-in `node:sqlite`.

| Table | Contents |
|---|---|
| `user`, `session`, `verification`, `account` | better-auth's own tables (created by its migrations). `user` gets an extra `role` column (`admin` or `member`). |
| `deck` | `id`, `owner_id` → user, `slug`, `name`, `data` (the same JSON a deck file holds today: boards, notes, blocks, history, ...), `created_at`, `updated_at`. `UNIQUE(owner_id, slug)`. |
| `deck_cover` | `deck_id` → deck, `content_type`, `bytes` (uploaded cover images, at most 8 MB, as today). |
| `agent_usage` | `user_id`, `at`, `model`, input/output/cache tokens, estimated cost. This is for visibility only (`dh-web usage` shows who spent what this month); the $20 cap itself is enforced by Anthropic. |

Keeping each deck as one JSON document means the `Deck` class, the history and the blocks need no changes. Only where
decks live changes. Slugs only need to be unique within each user's decks, so two people can both have
`krenko-goblins`.

### Login: better-auth with email codes

- **Library:** better-auth 1.7.x, with the Kysely adapter's `NodeSqliteDialect` (built-in SQLite, nothing native to
  compile) and the `emailOTP` plugin. Its settings:
  - `disableSignUp: true`: only accounts that already exist can log in. **The allowlist is the user table**, and only
    `dh-web users add` creates rows.
  - `storeOTP: "hashed"`, `expiresIn: 600`, `allowedAttempts: 5`, plus its rate limits on sending and checking codes,
    stored in the database so a restart doesn't reset them.
  - `sendVerificationOTP` sends nothing for an email without an account, and the response is the same either way.
  - `telemetry: { enabled: false }`; secure, HttpOnly cookies; `trustedOrigins` set to the site's public URL.
- **What it replaces:** the single-password login from PR #43 (password hashing, the session file, the login limiter).
  `dh-web --hash-password` and `DECKHELPER_PASSWORD_HASH` go away.
- **What stays:**
  - the cross-site (`Origin`/`Sec-Fetch-Site`) check on every write;
  - CSP and the other security headers;
  - body limits and the deny-by-default gate;
  - the systemd sandbox, the proxy configs, and fail-closed startup (`--require-auth` now means "database and email are
    configured").
- **Login page:** server-rendered like today: an email form, then a code form. No inline script, so it works under the CSP.
- **Local mode:** without `DECKHELPER_DATABASE`, `dh-web` stays a no-login app on `127.0.0.1` using files, as before.

### Sending the codes

There's no email library: the server calls the email provider's HTTPS API with `fetch`. The plan is **Resend**:
- **Cost:** its free tier is far beyond what a group of friends needs.
- **Settings:** `RESEND_API_KEY` and `DECKHELPER_MAIL_FROM=deck-helper <login@your-domain>`.
- **DNS:** you add the SPF and DKIM records Resend gives you for your domain, so codes don't land in spam.

The Resend key is a second secret. Whoever holds it can send email as your domain, so it lives in the same root-only
`/etc/deck-helper/deck-helper.env` as the Anthropic key.

### Agent and the shared $20

- **The cap:** the Anthropic workspace's monthly spend limit, $20. Once it's reached, Anthropic refuses requests until
  the next month. The app recognizes that error and shows everyone "The shared agent budget for this month is used up",
  not a raw API error.
- **Visibility:** every agent turn records its token usage per user (`agent_usage`), so `dh-web usage` can show who is
  spending it.
- **Safeguards that aren't budgets:** one running agent conversation per user at a time, and agent sessions tied to
  the user who opened them. Today a session ID is all you need; afterwards another user's session ID is a 404.
- **Models:** every user can pick any of the three models (decided). Opus costs more per token, so heavy Opus use
  reaches the shared $20 sooner; `dh-web usage` shows it.

### What else changes per user

- **The deck list, partial-slug lookup, imports, duplicate, rename, covers, history and blocks:** all scoped to the
  user's store.
- **`/api/config`:** reveals server paths, so admin only. Members get a short version (the agent model list and
  whether the agent is available).
- **Moxfield/Archidekt import:** works per user. The Moxfield user agent in the server's environment is yours and server-wide.
- **The Scryfall, EDHREC and Spellbook cache:** stays shared. It is public data, and sharing it makes the app faster
  for everyone.
- **The photo scan:** uses the agent key, so it counts toward the shared $20 like chat does.

### Command line on the server (admin)

```
dh-web users add <email> [--admin]       # allowlist someone (creates the account)
dh-web users remove <email> [--delete-decks]
dh-web users list                        # emails, roles, deck counts, last login
dh-web usage [--month 2026-12]           # agent spend per user
dh-web import-decks <dir> --owner <email>  # load JSON deck files (with covers/) into the database
dh-web export-decks <email> <dir>        # the reverse, for backups or leaving
dh-web backup <file>                     # consistent snapshot of the database (VACUUM INTO)
```

These run as the `deckhelper` user, like the CLI example in the deploy guide. The `dh` CLI gains database mode too
(`DECKHELPER_DATABASE` plus `DECKHELPER_USER=<email>`), so you can still script your own decks on the server.

## Migration

1. Deploy, then create your own account: `dh-web users add you@example.com --admin`.
2. `dh-web import-decks <your deck folder> --owner you@example.com` (17 decks and the `covers/` folder today). Each deck keeps its slug, history, blocks, notes
   and cover. The command prints a count, and refuses to overwrite a deck that's already there.
3. Check them in the browser, then keep the JSON files as a backup.

## Security checks this design must pass

- **Isolation, tested exhaustively:**
  - A test goes through **every** API route and **every** agent tool as user B against user A's deck slug. Each must
    answer 404, never data, and never change anything.
  - The route list is read from the app itself, so a route added later without scoping fails the test.
- **Fail closed:** a store request outside a user context in database mode throws.
- **No account guessing:** login responses and timing are the same for allowlisted and unknown emails, and no email
  goes to unknown addresses.
- **Removal takes effect at once:** removing a user, or demoting them, ends their sessions immediately.
- **Code guessing:** codes are hashed at rest, expire after 10 minutes, allow 5 attempts, and sending and checking are
  rate-limited.
- **Backups:** `dh-web backup` uses `VACUUM INTO`, written with mode 0600. The deploy guide's cron line changes to it;
  copying a live WAL database with `tar` can produce a corrupt copy.
- **Independent review:** the finished change gets another read-only adversarial review, like PR #43 did.

## Things to know before agreeing

- **You can read your friends' decks.** You run the server and hold the database, so you could. They should know that.
- **Email becomes part of logging in.** If Resend is down, or your domain's email records break, nobody new can log
  in until it's fixed. Existing sessions keep working.
- **New dependencies:** better-auth, Kysely, and their dependencies (zod, jose and others), about 15 packages. That is
  more code to trust than the hand-written login, in exchange for much more scrutiny than mine. Versions are pinned
  through `package-lock.json`.
- **Larger PR:** #43 grows substantially. I'll keep it in reviewable commits:
  1. Move deck storage behind `DeckStore`, with no change in behaviour. Every existing test still passes.
  2. Add the SQLite store and `import-decks` / `export-decks`.
  3. Add better-auth, email codes and the `users` commands, replacing the password login.
  4. Scope every route and agent session to the user, with the isolation test.
  5. Login and logout UI.
  6. Agent budget handling and usage tracking.
  7. Deploy kit and guide updates, then the independent review.
- **Sharing later:** a future `deck_access(deck_id, user_id, level)` table and a store that also returns shared decks.
  Nothing in this design blocks it.

## Answers from the owner

1. **Email provider:** a free option: Resend's free tier.
2. **Models for members:** every user can pick any of the three models (no restriction), as the agent panel does today.
3. **Invitation email:** no. The owner tells people when they've been added.

## Progress

- [x] Step 1: deck storage behind `DeckStore` (`packages/core/src/store.ts`), no change in behaviour.
- [x] Step 2: `SqliteDeckStore` (`packages/core/src/sqliteStore.ts`) and `transferDecks`. Checked by importing a copy
      of the owner's 17 decks into a test database and exporting them again: all 17 come back byte for byte identical.
- [x] Steps 3-6: accounts (`apps/web/server/accounts.ts`, `auth.ts`, `mail.ts`), per-user scoping, agent chat ownership,
      usage (`usage.ts`), the budget message, the admin commands (`admin.ts`) and the sidebar account display.
- [x] Step 7: deploy kit and `docs/DEPLOYMENT.md`.

## Where the build differs from this proposal

- **8-digit codes, 3 tries per code (not 6 digits and 5 tries),** with per-email limits: 3 codes per 15 minutes,
  10 codes per day, and 10 wrong codes per day before that email's logins pause for up to 24 hours. A successful
  login clears its wrong-code count. Every limit applies the same to emails without access. (The first build had
  6 digits and no daily limits; the security review on PR #43 showed that left about a 27% chance a year of guessing one
  member's code.)
- **The session cookie is `__Host-deck-helper.session_token`,** not better-auth's default `__Secure-` name.
- **Total email cap:** 80 login emails a day, everyone together (`DECKHELPER_MAIL_DAILY_LIMIT`).
- **Still no per-user agent limit, on purpose.** The security review pointed out that one member can use up the shared
  monthly budget. The owner kept it that way (2026-12-10): the Anthropic spend limit is the only cap, and the owner raises
  it if it's reached. `dh-web usage` shows who spent what.
- **better-auth's HTTP endpoints aren't mounted.** The server-rendered login pages call it directly, so its other
  endpoints (password reset, change email, update user and so on) can't be reached. Its own rate limiter only applies
  to those endpoints, so the limits are deck-helper's (per client, per email, wrong codes overall). They are counted
  in the database (`login_limits`, apps/web/server/limits.ts), because codes from one site work on every site sharing
  it: counted per process, each site would give a guesser the full allowance again.
- **`deck_cover` is keyed by owner and file name** (not a deck id), and decks by `(owner_id, slug)`. Every query
  filters on the owner.
- **`dh-web users remove` refuses while the person has decks**, unless `--delete-decks`. Decks belong to the account
  id, which a re-added email doesn't get back, so keeping them would orphan them. Export first to keep them.
- **The `dh` CLI has no database mode yet.** On the server, decks are reached through the web app (and its agent),
  or exported and imported with `dh-web export-decks` / `import-decks`.
- **Usage is recorded per API call** with a cost estimated at that moment from list prices (Haiku 5.5's long-prompt
  tier is priced per call), and photo scans count too.
