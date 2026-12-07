import { useEffect, useRef, useState } from "react";

interface Props {
  qty: number;
  /** Saves the new count (0 removes the card). Called once after a burst of clicks, with the final count. */
  onChange: (qty: number) => void;
  /** Show the count as a box you can type a number into (the card detail pane). */
  editable?: boolean;
  /** + / − keys anywhere on the page (outside text boxes) change this count: for the selected card. */
  hotkeys?: boolean;
  className?: string;
}

const SAVE_DELAY = 350; // ms of quiet after the last click before saving

/**
 * − count + for a card's number of copies. Clicks update the count at once and are saved together, so five quick
 * clicks on + add five copies (saving each click would race: each would send the count it saw, +1). Clicks don't
 * reach the row underneath (which would open the card).
 */
export default function QtyStepper({ qty, onChange, editable, hotkeys, className = "" }: Props) {
  const [value, setValue] = useState(qty);
  const [text, setText] = useState(String(qty));
  const pending = useRef<{ timer: number; qty: number } | null>(null);
  const save = useRef(onChange);
  save.current = onChange;

  useEffect(() => {
    if (!pending.current) { setValue(qty); setText(String(qty)); }
  }, [qty]);
  // Leaving (switching view, closing the pane) saves a click that is still waiting.
  useEffect(() => () => {
    const p = pending.current;
    if (p) { clearTimeout(p.timer); save.current(p.qty); }
  }, []);

  const set = (n: number, delay = SAVE_DELAY) => {
    const next = Math.max(0, Math.floor(n));
    setValue(next);
    setText(String(next));
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    if (next === qty) return; // back where it started: nothing to save
    if (delay === 0) save.current(next);
    else pending.current = { qty: next, timer: window.setTimeout(() => { pending.current = null; save.current(next); }, delay) };
  };
  const latest = useRef({ value, set });
  latest.current = { value, set };
  useEffect(() => {
    if (!hotkeys) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]")) return;
      const delta = e.key === "+" || e.key === "=" ? 1 : e.key === "-" || e.key === "_" ? -1 : 0;
      if (!delta) return;
      e.preventDefault();
      latest.current.set(latest.current.value + delta);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hotkeys]);
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const commitText = () => {
    const n = Number(text);
    if (text.trim() === "" || !Number.isFinite(n)) setText(String(value));
    else if (Math.floor(n) !== qty) set(n, 0);
  };

  return (
    <span className={`qty-stepper ${className}`} onClick={stop} onDoubleClick={stop}>
      <button type="button" onClick={() => set(value - 1)} title={value <= 1 ? "Remove from this board" : "Remove a copy"} aria-label="Remove a copy">−</button>
      {editable ? (
        <input
          type="number" min={0} value={text} aria-label="Copies"
          onChange={(e) => setText(e.target.value)}
          onBlur={commitText}
          onKeyDown={(e) => { if (e.key === "Enter") { commitText(); (e.target as HTMLInputElement).blur(); } if (e.key === "Escape") setText(String(value)); }}
        />
      ) : (
        <span className="qty-value">{value}</span>
      )}
      <button type="button" onClick={() => set(value + 1)} title="Add a copy" aria-label="Add a copy">+</button>
    </span>
  );
}
