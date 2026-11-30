import { useLayoutEffect, useRef, useState } from "react";
import { browserFontPx } from "../util";

/** Minimum column width at 100% scale, in units of the browser's default font size (259px at 16px), and the gap in rem. */
const MIN_COL_EM = 16.2;
const GAP_REM = 2;
/** A group's height in rows: its entries plus about this many for the heading and spacing. */
const HEAD_ROWS = 3;

/**
 * Split `weights` (in order) into at most `k` consecutive runs, minimizing the tallest run (linear partition).
 * Returns the index where each run starts.
 */
export function partition(weights: number[], k: number): number[] {
  const n = weights.length;
  k = Math.max(1, Math.min(k, n));
  if (n === 0) return [];
  const pre = [0];
  for (const w of weights) pre.push(pre[pre.length - 1] + w);
  const cost = (i: number, j: number) => pre[j] - pre[i]; // weights[i..j)
  // best[c][j]: minimal max-run height splitting the first j items into c runs; cut[c][j]: where the last run starts
  const best = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(Infinity));
  const cut = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(0));
  best[0][0] = 0;
  for (let c = 1; c <= k; c++)
    for (let j = 1; j <= n; j++)
      for (let i = c - 1; i < j; i++) {
        const v = Math.max(best[c - 1][i], cost(i, j));
        if (v < best[c][j]) { best[c][j] = v; cut[c][j] = i; }
      }
  const starts: number[] = [];
  for (let c = k, j = n; c > 0; c--) { starts.unshift(cut[c][j]); j = cut[c][j]; }
  return starts;
}

/**
 * Text-view layout: categories stay whole and in order, laid out in as many columns as the width allows (at least
 * MIN_COL_EM each, scaled), balanced by height, and stretched to use the full width.
 */
export default function TextColumns<T>({ items, rows, render, scale }: { items: T[]; rows: (item: T) => number; render: (item: T) => React.ReactNode; scale: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const minCol = MIN_COL_EM * browserFontPx() * scale;
  const gap = GAP_REM * rem;
  const fit = width ? Math.max(1, Math.floor((width + gap) / (minCol + gap))) : 1;
  const starts = partition(items.map((it) => rows(it) + HEAD_ROWS), fit);
  const cols = starts.map((s, c) => items.slice(s, starts[c + 1] ?? items.length));

  return (
    <div ref={ref} className="text-cols" style={{ gridTemplateColumns: `repeat(${Math.max(cols.length, 1)}, minmax(0, 1fr))` }}>
      {cols.map((col, c) => (
        <div key={c} className="text-col">{col.map(render)}</div>
      ))}
    </div>
  );
}
