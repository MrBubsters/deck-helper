import { useState } from "react";

/** The display modes the Cards and Recommended tabs share. Each one remembers its own size. */
export type View = "grid" | "list" | "text";
export const SCALE_MIN = 0.7;
export const SCALE_MAX = 2;
/** What each view's displayed 100% is relative to the base CSS sizes (Art's 100% is 125% of the original tile). */
export const SCALE_BASE: Record<View, number> = { grid: 1.25, text: 1, list: 1 };
export const VIEW_LABEL: Record<View, string> = { grid: "Art", text: "Text", list: "List" };

function load(storeKey: string): Record<View, number> {
  const out: Record<View, number> = { grid: 1, text: 1, list: 1 };
  try {
    const saved = JSON.parse(localStorage.getItem(storeKey) || "{}");
    for (const v of Object.keys(out) as View[]) {
      const n = Number(saved?.[v]);
      if (n >= SCALE_MIN && n <= SCALE_MAX) out[v] = n;
    }
  } catch { /* storage unavailable or corrupt: use defaults */ }
  return out;
}

/**
 * A UI choice remembered across decks and reloads (localStorage), limited to `allowed` values. Falls back to
 * `initial` when storage is unavailable or holds something else.
 */
export function useStoredChoice<T extends string>(storeKey: string, initial: T, allowed: readonly T[]) {
  const [value, setValue] = useState<T>(() => {
    try {
      const saved = localStorage.getItem(storeKey) as T | null;
      if (saved && allowed.includes(saved)) return saved;
    } catch { /* storage unavailable */ }
    return initial;
  });
  const set = (next: T) => {
    setValue(next);
    try { localStorage.setItem(storeKey, next); } catch { /* ignore */ }
  };
  return [value, set] as const;
}

/** Per-view scale for one tab, remembered in localStorage under `storeKey`. */
export function useViewScale(storeKey: string, view: View) {
  const [scales, setScales] = useState(() => load(storeKey));
  const scale = scales[view];
  const setScale = (n: number) =>
    setScales((prev) => {
      const next = { ...prev, [view]: n };
      try { localStorage.setItem(storeKey, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  /** What the CSS and mana symbols actually use. */
  return { scale, effScale: scale * SCALE_BASE[view], setScale };
}

export function ScaleControl({ view, scale, onChange }: { view: View; scale: number; onChange: (n: number) => void }) {
  return (
    <label className="scale" title={`Size of the ${VIEW_LABEL[view]} view (each view remembers its own)`}>
      Size
      <input type="range" min={SCALE_MIN} max={SCALE_MAX} step={0.05} value={scale} onChange={(e) => onChange(Number(e.target.value))} aria-label="Card size" />
      <span className="scale-val">{Math.round(scale * 100)}%</span>
      <button className="btn small" onClick={() => onChange(1)} disabled={scale === 1} title="Reset to 100%">Reset</button>
    </label>
  );
}
