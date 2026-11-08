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
import { BadRequest, NotFound, TOOLS, TOOLS_BY_NAME, callTool, config, service } from "@deck-helper/core";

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
const MAX_SESSIONS = 50;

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

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; name: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; preview: string }
  | { type: "deck_changed" }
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
  deck: string | null;
  messages: Msg[];
  busy: boolean;
}

/** Tool definitions for the Claude API, straight from the shared registry. */
export const apiTools = (): Anthropic.Beta.Messages.BetaTool[] =>
  TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema }));

export class Agent {
  readonly sessions = new Map<string, Session>();
  private client: Anthropic | undefined;
  private status_: AgentStatus | undefined;

  private readonly makeClient: () => Anthropic;

  /** `makeClient` is injectable for tests. */
  constructor(makeClient: () => Anthropic = () => new Anthropic()) {
    this.makeClient = makeClient;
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

  newSession(deck: string | null): Session {
    const s: Session = { id: crypto.randomUUID().replaceAll("-", "").slice(0, 12), deck, messages: [], busy: false };
    this.sessions.set(s.id, s);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    return s;
  }

  get(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new NotFound(`No agent session ${id}`);
    return s;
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

  /** Run one user turn: yields events until Claude is done (or an error stops it). */
  async *chat(sessionId: string, text: string, model?: string | null): AsyncGenerator<AgentEvent> {
    const s = this.get(sessionId);
    if (s.busy) {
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
          if (e instanceof Anthropic.RateLimitError) yield { type: "error", message: `Rate limited by the API (${e.message}). Try again shortly.` };
          else if (e instanceof Anthropic.APIConnectionError) yield { type: "error", message: "Could not reach the Claude API (network)." };
          else if (e instanceof Anthropic.APIError) yield { type: "error", message: `API error ${e.status ?? ""}: ${e.message}` };
          else throw e;
          return;
        }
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
        for (const b of toolUses) {
          yield { type: "tool_use", id: b.id, name: b.name, input: b.input };
          const r = await callTool(b.name, b.input); // validates the input against the tool's schema first
          let content = JSON.stringify(r.data);
          if (content.length > MAX_RESULT_CHARS)
            content = content.slice(0, MAX_RESULT_CHARS) + `\n...[truncated ${content.length - MAX_RESULT_CHARS} chars; ask for less, e.g. with_text=false or a smaller limit]`;
          results.push({ type: "tool_result", tool_use_id: b.id, content, is_error: !r.ok });
          yield { type: "tool_result", id: b.id, name: b.name, ok: r.ok, preview: content.slice(0, 600) };
          if (r.ok && TOOLS_BY_NAME.get(b.name)?.mutates) changed = true;
        }
        s.messages.push({ role: "user", content: results }); // all results of a turn in one message
        if (changed) yield { type: "deck_changed" };
      }
      yield { type: "done", usage, model: lastModel };
    } finally {
      s.busy = false;
    }
  }
}
