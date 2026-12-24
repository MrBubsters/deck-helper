import { CHART_COLORS } from "../brand";

const MANA_VALUES = ["0", "1", "2", "3", "4", "5", "6", "7"];
const COLOR_KEYS = Object.keys(CHART_COLORS);
const valueLabel = (manaValue: string) => (manaValue === "7" ? "7+" : manaValue);
const cards = (n: number) => `${n} card${n === 1 ? "" : "s"}`;

/**
 * The mana curve as stacked columns: nonland cards per mana value, each column split by card color (colorless is
 * its own part). A multicolor card counts under each of its colors, so a column's parts share its height in
 * proportion to their counts. Hovering a part names it; the legend gives the cards of each color.
 */
export default function ManaCurveChart({ curve, colors }: { curve: Record<string, number>; colors: Record<string, Record<string, number>> }) {
  const tallest = Math.max(1, ...MANA_VALUES.map((k) => curve[k] || 0));
  const totals = COLOR_KEYS.map((c) => [c, MANA_VALUES.reduce((sum, k) => sum + (colors[k]?.[c] || 0), 0)] as const).filter(([, n]) => n > 0);
  const summary = MANA_VALUES.filter((k) => curve[k]).map((k) => `${valueLabel(k)}: ${curve[k]}`).join(", ");

  return (
    <div className="curve-chart">
      <div className="curve" role="img" aria-label={`Nonland cards by mana value. ${summary || "No nonland cards."}`}>
        {MANA_VALUES.map((k) => {
          const total = curve[k] || 0;
          const height = (total / tallest) * 100;
          const parts = COLOR_KEYS.filter((c) => colors[k]?.[c]);
          return (
            <div key={k} className="bar-col">
              <div className="bar-plot">
                {total > 0 && <span className="bar-total" style={{ bottom: `${height}%` }}>{total}</span>}
                <div className="bar-stack" style={{ height: `${height}%` }}>
                  {parts.map((c) => (
                    <div
                      key={c} className="bar-seg" style={{ flexGrow: colors[k][c], background: CHART_COLORS[c].fill }}
                      title={`Mana value ${valueLabel(k)}: ${colors[k][c]} of ${cards(total)} ${colors[k][c] === 1 ? "is" : "are"} ${CHART_COLORS[c].name.toLowerCase()}`}
                    />
                  ))}
                </div>
              </div>
              <div className="bar-label">{valueLabel(k)}</div>
            </div>
          );
        })}
      </div>
      {totals.length > 0 && (
        <ul className="chart-legend" aria-label="Nonland cards by color">
          {totals.map(([c, n]) => (
            <li key={c}><i className="swatch" style={{ background: CHART_COLORS[c].fill }} />{CHART_COLORS[c].name} <b>{n}</b></li>
          ))}
        </ul>
      )}
    </div>
  );
}
