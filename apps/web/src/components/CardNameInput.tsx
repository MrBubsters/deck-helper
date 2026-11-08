import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { debounce } from "../util";

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSubmit?: (v: string) => void;
  placeholder?: string;
  commandersOnly?: boolean;
  autoFocus?: boolean;
}

/** Text input with Scryfall autocomplete. Enter calls onSubmit with the chosen/typed name. */
export default function CardNameInput({ value, onChange, onSubmit, placeholder, commandersOnly, autoFocus }: Props) {
  const [options, setOptions] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [idx, setIdx] = useState(-1);
  const box = useRef<HTMLDivElement>(null);

  const lookup = useMemo(
    () =>
      debounce((q: string) => {
        if (q.trim().length < 2) return setOptions([]);
        const p = commandersOnly ? api.search(`is:commander legal:commander name:/${q.replace(/[^\w\s',-]/g, "")}/`, 12).then((cs) => cs.map((c) => c.name)) : api.autocomplete(q);
        p.then((names) => {
          setOptions(names.slice(0, 12));
          setOpen(true);
          setIdx(-1);
        }).catch(() => setOptions([]));
      }, 180),
    [commandersOnly],
  );

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const choose = (name: string) => {
    onChange(name);
    setOpen(false);
    onSubmit?.(name);
  };

  return (
    <div className="ac" ref={box}>
      <input
        autoFocus={autoFocus}
        value={value}
        placeholder={placeholder}
        onChange={(e) => {
          onChange(e.target.value);
          lookup(e.target.value);
        }}
        onFocus={() => options.length && setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setIdx((i) => Math.min(i + 1, options.length - 1));
            setOpen(true);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setIdx((i) => Math.max(i - 1, -1));
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (open && idx >= 0) choose(options[idx]);
            else if (value.trim()) {
              setOpen(false);
              onSubmit?.(value.trim());
            }
          } else if (e.key === "Escape") setOpen(false);
        }}
      />
      {open && options.length > 0 && (
        <ul className="ac-list">
          {options.map((o, i) => (
            <li key={o} className={i === idx ? "active" : ""} onMouseDown={() => choose(o)}>
              {o}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
