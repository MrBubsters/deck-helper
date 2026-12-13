/**
 * In-app agent: a Claude tool loop over the shared tool registry (@deck-helper/core TOOLS), so it offers
 * exactly the tools the MCP server does.
 *
 * The browser opens a session for a deck, sends messages, and receives events while Claude thinks, calls
 * tools and answers. History lives here (in memory) so thinking and tool blocks are passed back unchanged,
 * as the API requires; the browser only sees rendered events.
 *
 * Credentials resolve through the Anthropic SDK (ANTHROPIC_API_KEY in the environment or a deck-helper .env).
 * DECKHELPER_MODEL / DECKHELPER_EFFORT set the defaults; the panel can switch models per message.
 */

import Anthropic from "@anthropic-ai/sdk";
import { BadRequest, NotFound, TOOLS, TOOLS_BY_NAME, callTool, config, scryfall, service, type CardSummary } from "@deck-helper/core";
import type { UsageEntry } from "./usage.ts";

export interface AgentModel {
  id: string;
  label: string;
  note: string;
  /** Takes the server-side refusal fallback parameter (Claude Haiku 5.5 has no server-side fallback). */
  fallbacks: boolean;
}

export const BASE_MODELS: AgentModel[] = [
  { id: "claude-haiku-5-5", label: "Haiku 5.5", note: "fastest, cheapest", fallbacks: false },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", note: "balanced (default)", fallbacks: true },
  { id: "claude-opus-5-5", label: "Opus 5.5", note: "strongest reasoning", fallbacks: true },
];

export const defaultModel = () => process.env.DECKHELPER_MODEL || "claude-sonnet-5-5";
export const effort = () => (process.env.DECKHELPER_EFFORT || "medium") as "low" | "medium" | "high" | "xhigh" | "max";
export function models(): AgentModel[] {
  const id = defaultModel();
  return BASE_MODELS.some((m) => m.id === id) ? BASE_MODELS : [...BASE_MODELS, { id, label: id, note: "from DECKHELPER_MODEL", fallbacks: false }];
}

const MAX_RESULT_CHARS = 40_000;
const MAX_TOOL_ROUNDS = 25;
const MAX_SESSIONS = 200;
/** Each user's oldest chats go first, so one user's new chats never push out another user's. */
const MAX_SESSIONS_PER_OWNER = 10;
/** The owner of every chat when the server runs without accounts (one local user). */
export const LOCAL_OWNER = "local";

export const SYSTEM = `You are the deck-helper agent, working inside a Commander (EDH) deck editor the user has open in
their browser. You have the same tools an agent gets through deck-helper's MCP server.

How to work:
- The user is looking at one deck; its slug is given below. Use that deck unless they name another.
- Read the deck (get_deck) and its notes (the plan) before proposing changes. Read oracle text (card_lookup)
  before recommending a card; recommend_cards' score is a ranking aid, not a decision.
- Commander decks are exactly 100 cards including commanders. Pair every add with a cut when the deck is full.
- Add suggestions to the maybeboard unless the user asks you to change the mainboard. Always pass a short
  \`reason\` with add/remove/move: the history is the user's audit trail.
- Keep replies short and concrete. Name cards precisely. Use plain prose or short lists; the UI shows your
  tool calls separately, so do not narrate them. Do not write tables.
- Prices come from Scryfall (USD). Game Changers (GC) matter for bracket discussions.

Combos: find_combos reports combos already in the deck (Commander Spellbook data) and ones a card away.
When the user worries about power level, check it and call out two-card combos, locks and game-winning combos
plainly, naming the pieces; suggest which piece to cut if they want the deck tamer.

Blocks: the user organizes decks into "blocks", overlapping groups of cards that each achieve one specific
goal feeding the overall strategy (like Moxfield tags). When asked to suggest blocks:
- Read the plan (notes), the commander and every card first (deck_oracle), and the existing blocks (get_blocks).
- Name blocks by the goal, not the card type ("Treasure engine", "Sac outlets", "Artifact recursion",
  "Protect Mishra"), plus the usual support blocks (Ramp, Card advantage, Removal, Wipes, Win cons) when they apply.
- Most cards should land in 2-3 blocks; every card should be in at least one. Aim for roughly 6-12 blocks.
- Give each block a one-sentence purpose that says how it feeds the strategy.
- Save them in one set_blocks call (they are saved as suggestions the user reviews), then reply with a short
  overview: each block with its count, the cards doing the most double duty, and thin blocks worth shoring up.
- Keep the user's existing accepted blocks; extend or refine them with edit_block only when asked.
`;

/** Photo scanning: what Claude is asked to read off a picture of cards, and the shape it answers in. */
export const SCAN_PROMPT = `This photo shows Magic: The Gathering cards laid out (possibly overlapping, fanned, rotated or in sleeves).
List every card you can see.

- Read the card's name from its title bar and give the exact English card name. For a double-faced or split
  card give the name you can see.
- Count copies: if the same card appears three times, report it once with qty 3. Basic lands are usually duplicated.
- If a title is partly hidden, glared or blurry but the art, type line and rules text let you identify the card,
  give your best identification and set certain to false. Never invent a card to fill a gap.
- Cards you can see but cannot identify at all go in the unreadable count, not in the list.
- Ignore tokens, emblems, dice, playmats and anything that is not a Magic card. A photo with no cards is an empty list.`;

const SCAN_SCHEMA = {
  type: "object",
  properties: {
    cards: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, qty: { type: "integer" }, certain: { type: "boolean" } },
        required: ["name", "qty", "certain"],
        additionalProperties: false,
      },
    },
    unreadable: { type: "integer" },
  },
  required: ["cards", "unreadable"],
  additionalProperties: false,
};

export const SCAN_MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
export type ScanMediaType = (typeof SCAN_MEDIA_TYPES)[number];
/** The API takes images up to 5 MB; the browser downscales photos well below this before sending. */
export const SCAN_MAX_BYTES = 5 * 1024 * 1024;

export interface ScanResult {
  /** Cards recognised and confirmed on Scryfall, merged by canonical name. */
  cards: { name: string; qty: number; certain: boolean; read_as: string; card: CardSummary }[];
  /** Names Claude read that Scryfall does not know (fix the spelling by hand). */
  not_found: { read_as: string; qty: number }[];
  /** Cards visible in the photo that could not be identified. */
  unreadable: number;
  model: string;
}

/** A scan that failed for a reason worth showing the user (refusal, cut-off answer, API trouble). */
export class ScanError extends Error {
  override name = "ScanError";
}

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; name: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; preview: string }
  /** `slug`: the viewed deck was renamed and now lives at this slug. */
  | { type: "deck_changed"; slug?: string }
  | { type: "error"; message: string }
  | { type: "done"; usage: { input: number; output: number; cache_read: number }; model: string | null };

export interface AgentStatus {
  available: boolean;
  model: string;
  effort?: string;
  models?: AgentModel[];
  reason?: string;
  hint?: string;
  warning?: string;
}

type Msg = Anthropic.Beta.Messages.BetaMessageParam;

interface Session {
  id: string;
  /** The user who opened the chat; nobody else can read or continue it. */
  owner: string;
  deck: string | null;
  messages: Msg[];
  busy: boolean;
}

export const BUDGET_USED_UP =
  "The shared agent budget for this month is used up, so Claude can't answer until it resets. Deck editing still works.";

/**
 * True when Anthropic refused a request because a spend limit was reached
 * (https://platform.claude.com/docs/en/api/rate-limits): a workspace or organization limit you set is a 400
 * invalid_request_error "You have reached your specified ... API usage limits"; the tier's monthly cap is a 429
 * with error_code enforced_spend_limit_reached; an empty prepaid balance says "Your credit balance is too low".
 */
export function isBudgetError(e: unknown): boolean {
  if (!(e instanceof Anthropic.APIError)) return false;
  const body = e.error as { error?: { type?: string; message?: string; details?: { error_code?: string } } } | undefined;
  const message = body?.error?.message ?? e.message ?? "";
  if (e.status === 429 && body?.error?.details?.error_code === "enforced_spend_limit_reached") return true;
  if (e.status === 400 && /you have reached your specified (workspace )?API usage limits/i.test(message)) return true;
  return /credit balance is too low/i.test(message);
}

/** What the user sees when a Claude API call fails, or null for errors that aren't from the API. */
export function apiErrorMessage(e: unknown): string | null {
  if (isBudgetError(e)) return BUDGET_USED_UP;
  if (e instanceof Anthropic.RateLimitError) return "The agent is busy right now (rate limited). Try again in a minute.";
  if (e instanceof Anthropic.APIConnectionError) return "Could not reach the Claude API (network).";
  if (e instanceof Anthropic.APIError) return `API error ${e.status ?? ""}: ${e.message}`;
  return null;
}

/** Tool definitions for the Claude API, straight from the shared registry. */
export const apiTools = (): Anthropic.Beta.Messages.BetaTool[] =>
  TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema }));

export class Agent {
  readonly sessions = new Map<string, Session>();
  private client: Anthropic | undefined;
  private status_: AgentStatus | undefined;

  private readonly makeClient: () => Anthropic;
  private readonly onUsage: (owner: string, entry: UsageEntry) => void;

  /** `makeClient` is injectable for tests. `onUsage` hears about every API call's token counts (usage.ts). */
  constructor(makeClient: () => Anthropic = () => new Anthropic(), options: { onUsage?: (owner: string, entry: UsageEntry) => void } = {}) {
    this.makeClient = makeClient;
    this.onUsage = options.onUsage ?? (() => {});
  }

  private record(owner: string, kind: UsageEntry["kind"], message: Anthropic.Beta.Messages.BetaMessage): void {
    try {
      this.onUsage(owner, {
        kind,
        model: message.model,
        input: message.usage.input_tokens,
        output: message.usage.output_tokens,
        cache_read: message.usage.cache_read_input_tokens ?? 0,
        cache_write: message.usage.cache_creation_input_tokens ?? 0,
      });
    } catch (error) {
      console.error(`deck-helper: couldn't record agent usage: ${(error as Error).message}`);
    }
  }

  private api(): Anthropic {
    return (this.client ??= this.makeClient());
  }

  /** Is the agent usable? Verified once per process with a free models.retrieve call. */
  async status(): Promise<AgentStatus> {
    if (this.status_?.available) return this.status_;
    const model = defaultModel();
    const hint = `Set ANTHROPIC_API_KEY in your environment or in ${config.configDir}/.env, then restart dh-web.`;
    try {
      await this.api().models.retrieve(model, {}, { timeout: 10_000, maxRetries: 0 });
      this.status_ = { available: true, model, effort: effort(), models: models() };
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) this.status_ = { available: false, model, reason: "No valid Claude API credentials were found.", hint };
      else if (e instanceof Anthropic.NotFoundError) this.status_ = { available: false, model, reason: `Model '${model}' was not found. Check DECKHELPER_MODEL.` };
      else if (e instanceof Anthropic.APIConnectionError)
        // offline: don't block the UI; the chat call reports the real error
        return { available: true, model, effort: effort(), models: models(), warning: "Could not reach the Claude API to verify credentials." };
      else this.status_ = { available: false, model, reason: String((e as Error).message ?? e).slice(0, 300), hint };
    }
    return this.status_;
  }

  newSession(deck: string | null, owner: string = LOCAL_OWNER): Session {
    const s: Session = { id: crypto.randomUUID().replaceAll("-", ""), owner, deck, messages: [], busy: false };
    const mine = [...this.sessions.values()].filter((other) => other.owner === owner && !other.busy);
    for (const old of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_PER_OWNER + 1))) this.sessions.delete(old.id);
    this.sessions.set(s.id, s);
    for (const old of this.sessions.values()) {
      if (this.sessions.size <= MAX_SESSIONS) break;
      if (!old.busy) this.sessions.delete(old.id);
    }
    return s;
  }

  /** A chat, only for the user who opened it: someone else's chat id is "not found", like a made-up one. */
  get(id: string, owner: string = LOCAL_OWNER): Session {
    const s = this.sessions.get(id);
    if (!s || s.owner !== owner) throw new NotFound(`No agent session ${id}`);
    return s;
  }

  /** True while this user has a chat turn running (one at a time per user, across all their chats). */
  isRunning(owner: string): boolean {
    for (const s of this.sessions.values()) if (s.owner === owner && s.busy) return true;
    return false;
  }

  private async system(s: Session): Promise<Anthropic.Beta.Messages.BetaTextBlockParam[]> {
    const d = new Date();
    let ctx = `Today is ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.`;
    if (s.deck) {
      try {
        const deck = await service.getDeck(s.deck, { history: 0 });
        ctx += `\nThe user is viewing deck slug '${deck.slug}': "${deck.name}", commanders ${deck.commanders.length ? deck.commanders.join(" / ") : "none"}, ${deck.card_count} cards. Notes: ${deck.notes || "(none)"}`;
      } catch (e) {
        if (!(e instanceof NotFound)) throw e;
        ctx += `\nThe user is viewing deck slug '${s.deck}'.`;
      }
    }
    return [
      { type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } },
      { type: "text", text: ctx },
    ];
  }

  private static modelParams(id: string): { model: string; betas?: Anthropic.Beta.AnthropicBeta[]; fallbacks?: "default" } {
    const spec = models().find((m) => m.id === id);
    if (!spec) throw new BadRequest(`Unknown model '${id}'`);
    return spec.fallbacks ? { model: id, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : { model: id };
  }

  /**
   * Read the cards in one photo: Claude lists the names it sees (structured output), then every name is
   * checked against Scryfall so only real cards come back.
   */
  async scan(image: { media_type: ScanMediaType; data: string }, model?: string | null, owner: string = LOCAL_OWNER): Promise<ScanResult> {
    const params = Agent.modelParams(model || defaultModel());
    let final: Anthropic.Beta.Messages.BetaMessage;
    try {
      final = await this.api().beta.messages.stream({
        ...params,
        max_tokens: 16000,
        thinking: { type: "adaptive" },
        output_config: { effort: effort(), format: { type: "json_schema", schema: SCAN_SCHEMA } },
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: image.media_type, data: image.data } },
            { type: "text", text: SCAN_PROMPT },
          ],
        }],
      }).finalMessage();
    } catch (e) {
      const message = apiErrorMessage(e);
      if (message === null) throw e;
      throw new ScanError(message);
    }
    this.record(owner, "scan", final);
    if (final.stop_reason === "refusal") throw new ScanError("The model declined to read this photo.");
    if (final.stop_reason === "max_tokens") throw new ScanError("The answer was cut off (too many cards in one photo?). Try fewer cards per photo.");
    const text = final.content.filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text").map((b) => b.text).join("");
    let read: { cards: { name: string; qty: number; certain: boolean }[]; unreadable: number };
    try {
      read = JSON.parse(text);
    } catch {
      throw new ScanError("The model's answer could not be read. Try the photo again.");
    }

    const seen = (read.cards ?? []).filter((c) => c && typeof c.name === "string" && c.name.trim()).map((c) => ({ ...c, name: c.name.trim(), qty: Math.max(1, Math.floor(Number(c.qty)) || 1) }));
    const { found } = await scryfall.collection(new Set(seen.map((c) => c.name)));
    const cards = new Map<string, ScanResult["cards"][number]>();
    const notFound = new Map<string, number>();
    for (const c of seen) {
      const card = found[c.name];
      if (!card) {
        notFound.set(c.name, (notFound.get(c.name) ?? 0) + c.qty);
        continue;
      }
      const hit = cards.get(card.name);
      if (hit) {
        hit.qty += c.qty;
        hit.certain &&= c.certain !== false;
      } else cards.set(card.name, { name: card.name, qty: c.qty, certain: c.certain !== false, read_as: c.name, card });
    }
    return {
      cards: [...cards.values()],
      not_found: [...notFound].map(([read_as, qty]) => ({ read_as, qty })),
      unreadable: Math.max(0, Math.floor(Number(read.unreadable)) || 0),
      model: final.model,
    };
  }

  /** Run one user turn: yields events until Claude is done (or an error stops it). */
  async *chat(sessionId: string, text: string, model?: string | null, owner: string = LOCAL_OWNER): AsyncGenerator<AgentEvent> {
    const s = this.get(sessionId, owner);
    if (this.isRunning(owner)) {
      yield { type: "error", message: "The agent is still working on the previous message." };
      return;
    }
    s.busy = true;
    try {
      let params: ReturnType<typeof Agent.modelParams>;
      try {
        params = Agent.modelParams(model || defaultModel());
      } catch (e) {
        yield { type: "error", message: (e as Error).message };
        return;
      }
      // Switching models mid-chat is fine: the API drops (unbilled) thinking blocks the new model can't read.
      s.messages.push({ role: "user", content: text });
      const usage = { input: 0, output: 0, cache_read: 0 };
      let lastModel: string | null = null;
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let final: Anthropic.Beta.Messages.BetaMessage;
        try {
          const stream = this.api().beta.messages.stream({
            ...params,
            max_tokens: 16000,
            system: await this.system(s),
            tools: apiTools(),
            messages: s.messages,
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort: effort() },
          });
          for await (const ev of stream) {
            if (ev.type === "content_block_delta") {
              if (ev.delta.type === "text_delta") yield { type: "text", text: ev.delta.text };
              else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) yield { type: "thinking", text: ev.delta.thinking };
            } else if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
              yield { type: "tool_start", name: ev.content_block.name };
            }
          }
          final = await stream.finalMessage();
        } catch (e) {
          if (round === 0) s.messages.pop(); // nothing happened this turn; let the user retry cleanly
          const message = apiErrorMessage(e);
          if (message === null) throw e;
          yield { type: "error", message };
          return;
        }
        this.record(owner, "chat", final);
        usage.input += final.usage.input_tokens;
        usage.output += final.usage.output_tokens;
        usage.cache_read += final.usage.cache_read_input_tokens ?? 0;
        lastModel = final.model;
        s.messages.push({ role: "assistant", content: final.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });

        if (final.stop_reason === "pause_turn") continue;
        const toolUses = final.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
        if (final.stop_reason === "refusal") {
          yield { type: "error", message: "The model declined this request." };
          break;
        }
        if (!toolUses.length) break;
        if (final.stop_reason === "max_tokens") {
          // a tool input cut off mid-way can still parse; never run it
          yield { type: "error", message: "Response was cut off (max_tokens); the tool call was not run." };
          s.messages.pop();
          break;
        }

        const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
        let changed = false;
        let renamed: string | undefined;
        for (const b of toolUses) {
          yield { type: "tool_use", id: b.id, name: b.name, input: b.input };
          const r = await callTool(b.name, b.input); // validates the input against the tool's schema first
          let content = JSON.stringify(r.data);
          if (content.length > MAX_RESULT_CHARS)
            content = content.slice(0, MAX_RESULT_CHARS) + `\n...[truncated ${content.length - MAX_RESULT_CHARS} chars; ask for less, e.g. with_text=false or a smaller limit]`;
          results.push({ type: "tool_result", tool_use_id: b.id, content, is_error: !r.ok });
          yield { type: "tool_result", id: b.id, name: b.name, ok: r.ok, preview: content.slice(0, 600) };
          if (r.ok && TOOLS_BY_NAME.get(b.name)?.mutates) changed = true;
          // A rename moves the deck to a new slug: the session (and the page) follow the deck being viewed.
          const moved = r.ok && b.name === "rename_deck" ? (r.data as { slug: string; from: string }) : null;
          if (moved && s.deck === moved.from && moved.slug !== moved.from) {
            s.deck = moved.slug;
            renamed = moved.slug;
          }
        }
        s.messages.push({ role: "user", content: results }); // all results of a turn in one message
        if (changed) yield renamed ? { type: "deck_changed", slug: renamed } : { type: "deck_changed" };
      }
      yield { type: "done", usage, model: lastModel };
    } finally {
      s.busy = false;
    }
  }
}
