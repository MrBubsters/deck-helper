import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface MenuItem {
  label: string;
  run?: () => void;
  /** Opens a submenu (on hover, click or →). */
  children?: MenuItem[];
  /** Shows a check mark: the item is a toggle that is on. */
  checked?: boolean;
  danger?: boolean;
  /** Draws a divider above the item. */
  sep?: boolean;
  /** A text field instead of a button; Enter submits it and closes the menu. */
  input?: { placeholder: string; onSubmit: (value: string) => void };
}

type Open = { x: number; y: number; items: MenuItem[] };

/** Keep a box inside the window: flip it left/up of the anchor when it would overflow. */
function place(el: HTMLElement, x: number, y: number, flipX = x) {
  const r = el.getBoundingClientRect();
  const left = x + r.width > window.innerWidth - 8 ? Math.max(8, flipX - r.width) : x;
  const top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.visibility = "visible";
}

function MenuList({ items, x, y, flipX, onClose, onBack, autoFocus }: {
  items: MenuItem[];
  x: number;
  y: number;
  flipX?: number;
  onClose: () => void;
  /** Closes this submenu and returns focus to its parent (←). */
  onBack?: () => void;
  autoFocus: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [sub, setSub] = useState<{ index: number; x: number; y: number; flipX: number; focus: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    place(ref.current, x, y, flipX);
    if (autoFocus) ref.current.querySelector<HTMLElement>("[role=menuitem], [role=menuitemcheckbox], input")?.focus();
  }, [x, y, flipX, autoFocus]);

  const openSub = (index: number, el: HTMLElement, focus: boolean) => {
    const r = el.getBoundingClientRect();
    setSub({ index, x: r.right + 2, y: r.top - 4, flipX: r.left - 2, focus });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const nodes = Array.from(ref.current?.querySelectorAll<HTMLElement>(":scope > [role=menuitem], :scope > [role=menuitemcheckbox], :scope > form input") ?? []);
    const at = nodes.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return; // the key belongs to a submenu
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      nodes[(at + (e.key === "ArrowDown" ? 1 : nodes.length - 1)) % nodes.length]?.focus();
    } else if (e.key === "ArrowRight") {
      const i = Number(nodes[at].dataset.index);
      if (items[i]?.children) { e.preventDefault(); openSub(i, nodes[at], true); }
    } else if (e.key === "ArrowLeft" && onBack) {
      e.preventDefault();
      onBack();
    }
  };

  return (
    <div ref={ref} className="ctx-menu" role="menu" style={{ left: x, top: y, visibility: "hidden" }} onKeyDown={onKeyDown}>
      {items.map((it, i) => {
        const cls = `${it.sep ? "sep" : ""} ${it.danger ? "danger" : ""}`;
        if (it.input) {
          const input = it.input;
          return (
            <form
              key={`${i}:${it.label}`} className={cls}
              onMouseEnter={() => setSub(null)}
              onSubmit={(e) => {
                e.preventDefault();
                const value = String(new FormData(e.currentTarget).get("value") ?? "").trim();
                if (value) { onClose(); input.onSubmit(value); }
              }}
            >
              <input name="value" data-index={i} placeholder={input.placeholder} aria-label={it.label} autoComplete="off" />
            </form>
          );
        }
        const hasChildren = !!it.children?.length;
        return (
          <button
            key={`${i}:${it.label}`}
            data-index={i}
            role={it.checked != null ? "menuitemcheckbox" : "menuitem"}
            aria-checked={it.checked ?? undefined}
            aria-haspopup={hasChildren || undefined}
            aria-expanded={hasChildren ? sub?.index === i : undefined}
            className={`${cls} ${sub?.index === i ? "open" : ""}`}
            onMouseEnter={(e) => (hasChildren ? openSub(i, e.currentTarget, false) : setSub(null))}
            onClick={(e) => {
              e.stopPropagation();
              if (hasChildren) return openSub(i, e.currentTarget, true);
              onClose();
              it.run?.();
            }}
          >
            {it.checked != null && <span className="ctx-check">{it.checked ? "✓" : ""}</span>}
            <span className="ctx-label">{it.label}</span>
            {hasChildren && <span className="ctx-arrow">›</span>}
          </button>
        );
      })}
      {sub && items[sub.index]?.children && (
        <MenuList
          items={items[sub.index].children!}
          x={sub.x} y={sub.y} flipX={sub.flipX}
          onClose={onClose}
          autoFocus={sub.focus}
          onBack={() => {
            const index = sub.index;
            setSub(null);
            ref.current?.querySelector<HTMLElement>(`:scope > [data-index="${index}"]`)?.focus();
          }}
        />
      )}
    </div>
  );
}

/**
 * A right-click menu. `open(e, items)` from an onContextMenu handler shows it at the pointer; render `menu`
 * anywhere (it portals to <body>). It closes on Escape, a click elsewhere, scrolling or resizing.
 */
export function useContextMenu() {
  const [state, setState] = useState<Open | null>(null);
  const close = useCallback(() => setState(null), []);
  const open = useCallback((e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    // A keyboard-opened menu (Shift+F10 / the menu key) has no pointer position: use the element's corner.
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const fromKeyboard = e.clientX === 0 && e.clientY === 0;
    setState({ x: fromKeyboard ? r.left + 8 : e.clientX, y: fromKeyboard ? r.top + 8 : e.clientY, items });
  }, []);

  useEffect(() => {
    if (!state) return;
    const returnFocus = document.activeElement as HTMLElement | null;
    const outside = (e: Event) => { if (!(e.target as Element | null)?.closest?.(".ctx-menu")) close(); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); close(); }
    };
    // Scrolling inside the menu is fine; scrolling the page would leave it floating over the wrong card.
    const scroll = (e: Event) => { if (!(e.target as Element | null)?.closest?.(".ctx-menu")) close(); };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("contextmenu", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("contextmenu", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      if (returnFocus?.isConnected && document.activeElement === document.body) returnFocus.focus();
    };
  }, [state, close]);

  const menu = state ? createPortal(<MenuList items={state.items} x={state.x} y={state.y} onClose={close} autoFocus />, document.body) : null;
  return { open, close, menu };
}
