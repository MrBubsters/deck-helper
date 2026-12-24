import { useEffect, useState } from "react";
import { api } from "../api";
import type { Analysis, BracketAnswer, Deck } from "../types";

type BracketResult = NonNullable<BracketAnswer["bracket"]>;
import { money } from "../util";
import type { DeckOps } from "./DeckView";
import { useToast } from "./Toast";
import { useCardPane } from "./cardPane";
import ColorBalance from "./ColorBalance";
import ManaCurveChart from "./ManaCurveChart";
import ManabasePanel from "./ManabasePanel";

/** "18 (high; typical 10-12)" -> "high", "6 (want 8-12)" -> "low" */
function gapLabel(g: string): string {
  return g.includes("high") ? "high" : "low";
}

export default function AnalyzeTab({ deck }: { deck: Deck; ops: DeckOps }) {
  const [a, setA] = useState<Analysis | null>(null);
  /** The card shown beside the analysis (picked in the mana base panel). */
  const cardPane = useCardPane(deck);
  const toast = useToast();
  useEffect(() => {
    api.analyze(deck.slug).then(setA).catch((e) => toast.error(e.message));
  }, [deck, toast]);
  /** The Commander bracket: null for a format without brackets, undefined until it arrives (or if it fails). */
  const [bracket, setBracket] = useState<BracketResult | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api.bracket(deck.slug).then((r) => live && setBracket(r.bracket)).catch(() => live && setBracket(undefined));
    return () => { live = false; };
  }, [deck]);

  if (!a) return <div className="tab-status pad muted">Analyzing…</div>;

  const T = a.targets;
  const roleNames = Array.from(new Set([...Object.keys(T), ...Object.keys(a.roles)])).filter((r) => r !== "land");
  const sizeOk = a.deck_size.exact ? a.card_count === a.deck_size.min : a.card_count >= a.deck_size.min;

  return (
    <div className={`analyze-tab ${cardPane.hostClass}`}>
    <div className="analyze">
      <section className="panel an-summary">
        <div className="an-facts">
          <span>{a.format_label}</span>
          <span><b className={sizeOk ? "" : "warn"}>{a.card_count}</b>{a.deck_size.min ? ` of ${a.deck_size.min}` : ""} cards</span>
          <span>Color identity <b>{a.color_identity || "C"}</b></span>
          <span><b>{money(a.est_price_usd)}</b></span>
          <span><b>{a.game_changers.length}</b> Game Changer{a.game_changers.length === 1 ? "" : "s"}</span>
          {bracket && (
            <span title={`The lowest Commander bracket this list fits, by the brackets update of ${bracket.updated}. Brackets describe expectations: intent and your table decide.`}>
              Bracket <b>{bracket.bracket}</b> {bracket.name}
            </span>
          )}
        </div>
        {a.game_changers.length > 0 && !bracket && <div className="small muted">{a.game_changers.join(", ")}</div>}
        {bracket && (
          <div className="an-bracket small">
            {bracket.reasons.length === 0 ? (
              <div className="muted">Nothing in the list goes beyond bracket 2 (Battlecruiser): no Game Changers, two-card combos, mass land denial or multiple extra turns. Bracket 1 (Exhibition) has the same limits and is a matter of intent.</div>
            ) : (
              <ul>
                {bracket.reasons.map((r) => (
                  <li key={r.text}><span className="tag">{r.bracket}</span> {r.text}<span className="muted">: {r.cards.join(", ")}</span></li>
                ))}
              </ul>
            )}
            {!bracket.complete && <div className="muted">Commander Spellbook couldn't be reached, so combos, extra turns and mass land denial weren't checked. The bracket may be higher.</div>}
          </div>
        )}
        {a.issues.length === 0 ? (
          <p className="ok an-status">No issues. Deck is {a.format_label}-legal{a.deck_size.min ? ` and ${a.deck_size.exact ? "exactly" : "at least"} ${a.deck_size.min} cards` : ""}.</p>
        ) : (
          <ul className="issues an-status">
            {a.issues.map((i, k) => <li key={k}>{i}</li>)}
          </ul>
        )}
      </section>

      <section className="panel">
        <h3>Mana curve <span className="muted">avg {a.avg_cmc_nonland} (nonland)</span></h3>
        <ManaCurveChart curve={a.curve} colors={a.curve_colors} />
        <div className="an-types">
          {Object.entries(a.types).map(([t, n]) => (
            <span key={t}>{t} <b>{n}</b></span>
          ))}
        </div>
      </section>

      <ColorBalance mana={a.mana} />

      <section className="panel">
        <h3>Roles</h3>
        <table className="roles">
          <thead>
            <tr><th>Role</th><th className="num">Have</th><th>Target</th><th></th></tr>
          </thead>
          <tbody>
            <tr>
              <td>Lands</td>
              <td className="num">{a.types.Land || 0}</td>
              <td className="muted target">{T.land ? `${T.land[0]}–${T.land[1]}` : ""}</td>
              <td>{a.role_gaps.land && <span className="tag warn">{gapLabel(a.role_gaps.land)}</span>}</td>
            </tr>
            {roleNames.map((r) => (
              <tr key={r}>
                <td>{r.replace("_", " ")}</td>
                <td className="num">{a.roles[r] || 0}</td>
                <td className="muted target">{T[r] ? `${T[r][0]}–${T[r][1]}` : ""}</td>
                <td>
                  {a.role_gaps[r] && <span className="tag warn">{gapLabel(a.role_gaps[r])}</span>}
                  {a.role_cards?.[r] && <details className="inline"><summary className="muted small">{a.role_cards[r].length} cards</summary><div className="small">{a.role_cards[r].join(", ")}</div></details>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">Role tags are regex heuristics on oracle text, good for counting, not for judging a card.</p>
      </section>

      <ManabasePanel deck={deck} selected={cardPane.selected} onSelect={cardPane.toggle} />
    </div>
    {cardPane.pane}
    </div>
  );
}
