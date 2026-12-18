import { CHART_COLORS, ManaSymbol } from "../brand";
import type { Analysis } from "../types";

const COLOR_KEYS = ["W", "U", "B", "R", "G", "C"];
/** A part narrower than this share of the bar is too small to print its percentage. */
const MIN_LABELED_SHARE = 0.08;
const percent = (share: number) => `${Math.round(share * 100)}%`;

/** One bar that splits a total into its colors, each part as wide as its share. */
function ShareBar({ label, unit, counts }: { label: string; unit: string; counts: Record<string, number> }) {
  const keys = COLOR_KEYS.filter((c) => counts[c]);
  const total = keys.reduce((sum, c) => sum + counts[c], 0);
  const describe = (c: string) => `${CHART_COLORS[c].name}: ${counts[c]} ${unit} (${percent(counts[c] / total)})`;
  return (
    <>
      <div className="share-label">{label}</div>
      {total === 0 ? (
        <div className="share-bar empty muted small">none</div>
      ) : (
        <div className="share-bar" role="img" aria-label={`${label}. ${keys.map(describe).join(", ")}`}>
          {keys.map((c) => (
            <div key={c} className="share-seg" style={{ flexGrow: counts[c], background: CHART_COLORS[c].fill, color: CHART_COLORS[c].ink }} title={describe(c)}>
              {counts[c] / total >= MIN_LABELED_SHARE ? percent(counts[c] / total) : ""}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Color distribution: what the deck's costs ask for (colored mana symbols) against what its lands can make,
 * as two bars to compare and a table with the counts behind them.
 */
export default function ColorBalance({ mana }: { mana: Analysis["mana"] }) {
  const keys = COLOR_KEYS.filter((c) => mana.symbols[c] || mana.sources[c] !== undefined);
  const symbolTotal = Object.values(mana.symbols).reduce((sum, n) => sum + n, 0);
  const sourceTotal = Object.values(mana.sources).reduce((sum, n) => sum + n, 0);
  const share = (n: number | undefined, total: number) => (n && total ? percent(n / total) : "");

  return (
    <section className="panel color-balance">
      <h3>Color distribution <span className="muted">what costs ask for and what lands make</span></h3>
      {keys.length === 0 ? (
        <p className="muted small">No colored mana symbols or mana-producing lands yet.</p>
      ) : (
        <>
          <div className="share-bars">
            <ShareBar label="Cost symbols" unit="symbols" counts={mana.symbols} />
            <ShareBar label="Land sources" unit="lands" counts={mana.sources} />
          </div>
          <table className="roles color-table">
            <thead>
              <tr><th>Color</th><th className="num">Symbols</th><th className="num">Share</th><th className="num">Lands</th><th className="num">Share</th></tr>
            </thead>
            <tbody>
              {keys.map((c) => (
                <tr key={c}>
                  <td><ManaSymbol token={c} size={14} /> {CHART_COLORS[c].name}</td>
                  <td className="num">{mana.symbols[c] || 0}</td>
                  <td className="num share">{share(mana.symbols[c], symbolTotal)}</td>
                  <td className="num">{mana.sources[c] || 0}</td>
                  <td className="num share">{share(mana.sources[c], sourceTotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">
            Symbols are the colored mana symbols in the costs of your spells and commanders; a hybrid symbol counts for each of its colors.
            A land counts once for every color it can make, so the lands column adds up to more than your land count. Colorless lands make only colorless mana.
          </p>
        </>
      )}
    </section>
  );
}
