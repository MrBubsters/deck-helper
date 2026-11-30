import { useEffect, useState } from "react";
import { api } from "../api";
import { ManaCost, ManaPips } from "../brand";
import type { Deck, ManabaseResult } from "../types";

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const rateClass = (x: number) => (x >= 0.9 ? "ok" : x >= 0.8 ? "" : "warn");
const delayClass = (x: number) => (x <= 0.3 ? "ok" : x <= 0.6 ? "" : "warn");

/**
 * Mana base color analysis (Monte Carlo, run on demand: a few thousand simulated games take a second or two).
 * Benchmarks: 90% on-curve or 0.3 turns average delay is strong; below 80% or over 0.6 needs work.
 */
export default function ManabasePanel({ deck }: { deck: Deck }) {
  const [m, setM] = useState<ManabaseResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { setM(null); setError(""); }, [deck.slug]);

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

  const spells = m ? (showAll ? m.spells : m.spells.slice(0, 12)) : [];
  return (
    <div className="panel manabase">
      <h3>
        Mana base
        {m && <span className={`tag ${m.rating === "strong" ? "ok" : m.rating === "ok" ? "" : "warn"}`}>{m.rating}</span>}
        <span className="spacer" />
        <button className="btn small primary" onClick={run} disabled={busy}>{busy ? "Simulating…" : m ? "Re-run" : "Analyze mana"}</button>
      </h3>
      {!m && !busy && !error && (
        <p className="muted small">
          Simulates a few thousand games to see how often each spell can be cast on curve with this deck's lands and mana rocks/dorks.
          90% on curve (or under 0.3 turns late on average) is strong; under 80% (or over 0.6) needs work.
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
              <h4 className="mb-sub">What one more land would do</h4>
              <div className="row gap wrap">
                {m.variants.map((v) => (
                  <span key={v.label} className="chip" title={`${pct(v.cast_rate)} on curve, ${v.avg_delay.toFixed(2)} turns delay`}>
                    {v.label} <b className={v.cast_rate_delta > 0.005 ? "ok" : ""}>{v.cast_rate_delta >= 0 ? "+" : ""}{(v.cast_rate_delta * 100).toFixed(1)} pts</b>
                  </span>
                ))}
              </div>
              <div className="small muted">Changes under about half a point are within simulation noise.</div>
            </>
          )}

          <h4 className="mb-sub">Hardest to cast on curve</h4>
          <table className="roles mb-spells">
            <thead><tr><th>Card</th><th>Cost</th><th className="num">Turn</th><th className="num">On curve</th><th className="num">Delay</th></tr></thead>
            <tbody>
              {spells.map((s) => (
                <tr key={s.name}>
                  <td className="mb-name">{s.name}{s.qty > 1 ? <span className="muted"> ×{s.qty}</span> : null}{s.commander ? <span className="tag">CMDR</span> : null}</td>
                  <td><ManaCost cost={s.mana_cost} size={13} /></td>
                  <td className="num">{s.turn}</td>
                  <td className={`num ${rateClass(s.cast_rate)}`}>{pct(s.cast_rate)}</td>
                  <td className={`num ${delayClass(s.avg_delay)}`}>{s.avg_delay.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {m.spells.length > 12 && (
            <button className="btn small ghost" onClick={() => setShowAll((v) => !v)}>{showAll ? "Show fewer" : `Show all ${m.spells.length}`}</button>
          )}
          <ul className="small muted mb-notes">{m.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </>
      )}
    </div>
  );
}
