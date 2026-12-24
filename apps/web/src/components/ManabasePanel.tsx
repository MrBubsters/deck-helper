import { useEffect, useState } from "react";
import { api } from "../api";
import { ManaCost, ManaPips } from "../brand";
import type { Deck, ManabaseResult, ManabaseSettings } from "../types";
import { useToast } from "./Toast";

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const rateClass = (x: number) => (x >= 0.87 ? "ok" : x >= 0.8 ? "" : "warn");
const delayClass = (x: number) => (x <= 0.4 ? "ok" : x <= 0.6 ? "" : "warn");

/** Mana off a card's cost (generic first, then colored): a small number box that saves on Enter or blur. */
function DiscountInput({ value, onSave }: { value: number; onSave: (n: number) => void }) {
  const [v, setV] = useState(value ? String(value) : "");
  useEffect(() => setV(value ? String(value) : ""), [value]);
  const commit = () => {
    const n = Math.max(0, Math.min(20, Math.floor(Number(v) || 0)));
    if (n !== value) onSave(n);
  };
  return (
    <input
      className="mb-discount" inputMode="numeric" value={v} placeholder="–" aria-label="Mana off"
      title="Mana this card usually costs less (e.g. The Great Henge with a 4-power creature: 4). Generic mana comes off first, then colored symbols from the end of the cost."
      onChange={(e) => setV(e.target.value.replace(/[^0-9]/g, ""))} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** A card name that opens the card's art and text beside the analysis. */
function CardName({ name, isSelected, onSelect }: { name: string; isSelected: boolean; onSelect: (name: string) => void }) {
  return (
    <button className={`mb-card${isSelected ? " selected" : ""}`} aria-pressed={isSelected} title={`${name} (click for the card)`} onClick={() => onSelect(name)}>
      {name}
    </button>
  );
}

/**
 * Mana base color analysis (Monte Carlo, run on demand: several thousand simulated games take about a second).
 * Deck and color averages are weighted by mana value. Settings (play/draw, free mulligan, cost discounts, skipped
 * cards) are saved on the deck. Clicking a card name calls `onSelect` so the tab can show the card.
 */
export default function ManabasePanel({ deck, selected, onSelect }: { deck: Deck; selected: string | null; onSelect: (name: string) => void }) {
  const [m, setM] = useState<ManabaseResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const toast = useToast();
  // Settings as saved on the deck, updated locally on every save so the controls reflect it right away.
  const [local, setLocal] = useState<ManabaseSettings>(deck.manabase ?? {});
  useEffect(() => { setM(null); setError(""); setLocal(deck.manabase ?? {}); }, [deck.slug]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async () => {
    setBusy(true);
    setError("");
    try {
      setM(await api.manabase(deck.slug));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  /** Save a settings change, then re-run if results are showing. */
  const save = async (s: ManabaseSettings) => {
    try {
      const r = await api.setManabaseSettings(deck.slug, s);
      setLocal(r.manabase ?? {});
      if (m) await run();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const free = local.free_mulligan ?? deck.format_rules.commander;
  const discounts = local.discounts ?? {};
  const ignore = local.ignore ?? [];
  const spells = m ? (showAll ? m.spells : m.spells.slice(0, 12)) : [];

  return (
    <div className="panel manabase">
      <h3>
        Mana base
        {m && <span className={`tag ${m.rating === "strong" ? "ok" : m.rating === "ok" ? "" : "warn"}`}>{m.rating}</span>}
        <span className="spacer" />
        <button className="btn small primary" onClick={run} disabled={busy}>{busy ? "Simulating…" : m ? "Re-run" : "Analyze mana"}</button>
      </h3>

      <div className="row gap wrap mb-settings">
        <label className="row small" title="Commander's first mulligan is free: draw a new seven without putting a card back. Simulated hands with fewer than 3 or more than 5 lands take it.">
          <input type="checkbox" checked={free} onChange={(e) => save({ free_mulligan: e.target.checked })} /> Free mulligan
        </label>
      </div>

      {!m && !busy && !error && (
        <p className="muted small">
          Simulates thousands of games (drawing a card every turn, turn 1 included) to see how often each spell can be cast on curve with this deck's lands and mana rocks/dorks.
          Averages are weighted by mana value. Under 0.4 turns late and 87%+ on curve is strong; over 0.6 turns or under 80% needs work.
        </p>
      )}
      {error && <div className="banner warn">{error}</div>}
      {m && (
        <>
          <div className="kv">
            <span>On curve <b className={rateClass(m.cast_rate)}>{pct(m.cast_rate)}</b></span>
            <span>Avg delay <b className={delayClass(m.avg_delay)}>{m.avg_delay.toFixed(2)} turns</b></span>
            <span>Lands <b>{m.lands}</b> / {m.deck_size}</span>
            <span>Ramp <b>{m.ramp.reduce((s, r) => s + r.qty, 0)}</b></span>
            <span className="small">{m.sims.toLocaleString()} games</span>
          </div>

          <table className="roles mb-colors">
            <thead><tr><th>Color</th><th className="num">Sources</th><th className="num">Spells</th><th className="num">On curve</th><th className="num">Delay</th></tr></thead>
            <tbody>
              {Object.entries(m.by_color).map(([c, v]) => (
                <tr key={c}>
                  <td><ManaPips colors={c} size={14} /></td>
                  <td className="num">{v.sources}</td>
                  <td className="num">{v.spells}</td>
                  <td className={`num ${rateClass(v.cast_rate)}`}>{pct(v.cast_rate)}</td>
                  <td className={`num ${delayClass(v.avg_delay)}`}>{v.avg_delay.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {m.variants.length > 0 && (
            <>
              <h4 className="mb-sub">Swap one spell for a land</h4>
              <div className="row gap wrap">
                {m.variants.map((v) => (
                  <span key={v.label} className="chip" title={`${pct(v.cast_rate)} on curve, ${v.avg_delay.toFixed(2)} turns delay (${v.avg_delay_delta >= 0 ? "+" : ""}${v.avg_delay_delta.toFixed(2)})`}>
                    {v.add} <b className={v.cast_rate_delta > 0.005 ? "ok" : ""}>{v.cast_rate_delta >= 0 ? "+" : ""}{(v.cast_rate_delta * 100).toFixed(1)} pts</b>
                  </span>
                ))}
              </div>
              <div className="small muted">Differences of a few tenths of a point are within simulation noise; the order is reliable.</div>
            </>
          )}

          {m.cost_reducers.length > 0 && (
            <>
              <h4 className="mb-sub">Cost reductions</h4>
              <div className="small muted">These usually cost less than their mana value. Click a card to read it, then set how much mana it typically saves, or skip it. A discount takes generic mana first, then colored symbols.</div>
              <table className="roles mb-reducers">
                <tbody>
                  {m.cost_reducers.map((r) => (
                    <tr key={r.name}>
                      <td className="mb-name"><CardName name={r.name} isSelected={selected === r.name} onSelect={onSelect} /><div className="small muted">{r.hint}{r.suggested ? ` (suggested: ${r.suggested})` : ""}</div></td>
                      <td className="num"><DiscountInput value={discounts[r.name] ?? 0} onSave={(n) => save({ discounts: { [r.name]: n } })} /></td>
                      <td>
                        <label className="row small">
                          <input type="checkbox" checked={ignore.includes(r.name)} onChange={(e) => save({ ignore: e.target.checked ? [...ignore, r.name] : ignore.filter((x) => x !== r.name) })} /> skip
                        </label>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}

          <h4 className="mb-sub">Hardest to cast on curve</h4>
          <table className="roles mb-spells">
            <thead><tr><th>Card</th><th>Cost</th><th className="num">Turn</th><th className="num">On curve</th><th className="num">Delay</th><th className="num" title="Mana it usually costs less: generic first, then colored symbols">Discount</th></tr></thead>
            <tbody>
              {spells.map((s) => (
                <tr key={s.name}>
                  <td className="mb-name"><CardName name={s.name} isSelected={selected === s.name} onSelect={onSelect} />{s.qty > 1 ? <span className="muted"> ×{s.qty}</span> : null}{s.commander ? <span className="tag">CMDR</span> : null}</td>
                  <td><ManaCost cost={s.mana_cost} size={13} /></td>
                  <td className="num">{s.turn}</td>
                  <td className={`num ${rateClass(s.cast_rate)}`}>{pct(s.cast_rate)}</td>
                  <td className={`num ${delayClass(s.avg_delay)}`}>{s.avg_delay.toFixed(2)}</td>
                  <td className="num"><DiscountInput value={s.discount ?? 0} onSave={(n) => save({ discounts: { [s.name]: n } })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {m.spells.length > 12 && (
            <button className="btn small ghost" onClick={() => setShowAll((v) => !v)}>{showAll ? "Show fewer" : `Show all ${m.spells.length}`}</button>
          )}
          {ignore.length > 0 && <div className="small muted">Skipped: {ignore.join(", ")}</div>}
          <ul className="small muted mb-notes">{m.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </>
      )}
    </div>
  );
}
