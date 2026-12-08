import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import type { Card, Deck, DeckToken } from "../types";
import { primaryType } from "../util";
import * as pt from "../playtest";
import type { Game, PCard, Zone } from "../playtest";

const MAX_UNDO = 100;
const RATIO = 1.4; // card height / width
const DRAG_START = 3; // px the pointer travels before a press becomes a drag

type Menu = { x: number; y: number; items: { label: string; run: () => void; sep?: boolean }[] };
/** A pile opened as a list: `top` = only the top N of the library, in order; otherwise all cards (library: A-Z, shuffled on close). */
type Viewer = { zone: Zone; top?: number };
/** A drag: the grabbed card (fx/fy: where on it, 0..1) and every card moving with it, at its px offset from the grabbed one. */
type Drag = { card: PCard; fx: number; fy: number; group: { card: PCard; dx: number; dy: number }[] };
/** A copied card: what a pasted token copy shows, and its place relative to the others copied with it (0..1 of the table). */
type Clip = pt.TokenSpec & { ox: number; oy: number };
const NONE: ReadonlySet<number> = new Set();
const withModifier = (e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => e.shiftKey || e.ctrlKey || e.metaKey;

/** A number kept in localStorage (card sizes). */
function useStoredNumber(key: string, initial: number, min: number, max: number): [number, (n: number) => void] {
  const [v, setV] = useState(() => {
    try {
      const n = Number(localStorage.getItem(key));
      return n >= min && n <= max ? n : initial;
    } catch { return initial; }
  });
  return [v, (n) => { setV(n); try { localStorage.setItem(key, String(n)); } catch { /* storage unavailable */ } }];
}

function SizeSlider({ value, onChange, min, max, label }: { value: number; onChange: (n: number) => void; min: number; max: number; label: string }) {
  return (
    <label className="pt-size" title={label}>
      <span>Size</span>
      <input type="range" min={min} max={max} step={2} value={value} aria-label={label} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

/** The image for the face of a card that's showing: a transformed card shows its back face. */
const faceImage = (card: PCard, data?: Card) =>
  card.token ? card.image : card.transformed && data?.images?.back ? data.images.back : data?.images?.normal || data?.images?.small;
/** Name and type line of the face that's showing (for cards without an image, and the preview). */
const faceText = (card: PCard, data?: Card) => {
  if (card.token) return { name: card.name, type: card.note || "Token" };
  const i = card.transformed ? 1 : 0;
  return { name: card.name.split(" // ")[i] ?? card.name, type: (data?.type_line ?? "").split(" // ")[i] ?? data?.type_line ?? "" };
};
const isDoubleFaced = (data?: Card) => !!data?.images?.back;

/** Printed power/toughness: a card's own, a token's from its description ("Creature — Bird · 1/1"), 2/2 face down. */
const printedPT = (card: PCard, data?: Card) => {
  if (card.faceDown) return "2/2";
  if (card.token) return card.note?.match(/(?:^|[\s·])([\d*+-]+\/[\d*+-]+)\s*$/)?.[1] ?? "";
  return data?.power != null && data.toughness != null ? `${data.power}/${data.toughness}` : "";
};

/**
 * The face of a card: its image, or its name and type when there is none (custom tokens). `onCounter`: the counter
 * badge can be clicked (+1; Shift-click or right-click −1). `children`: extra badges that turn with the card.
 */
function Face({ card, data, onCounter, children }: { card: PCard; data?: Card; onCounter?: (delta: number) => void; children?: React.ReactNode }) {
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const counters = card.counters > 0 && (onCounter ? (
    <span
      className="pt-counters click" role="button" title="Counters: click to add one, Shift-click or right-click to remove one"
      onPointerDown={stop} onDoubleClick={stop}
      onClick={(e) => { e.stopPropagation(); onCounter(e.shiftKey ? -1 : 1); }}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onCounter(-1); }}
    >{card.counters}</span>
  ) : <span className="pt-counters" title="Counters">{card.counters}</span>);
  if (card.faceDown) return <div className="pt-card-face pt-facedown" title="Face down">{counters}{children}</div>;
  const img = faceImage(card, data);
  const text = faceText(card, data);
  return (
    <div className="pt-card-face">
      {img ? <img src={img} alt={card.name} draggable={false} /> : (
        <div className="pt-card-text">
          <b>{text.name}</b>
          <span>{text.type}</span>
        </div>
      )}
      {counters}
      {children}
    </div>
  );
}

/**
 * Solo playtester: a full-screen table for goldfishing the deck. Shuffle up, mulligan, play cards, tap, take turns.
 * The battlefield is free-form: cards sit where you put them and can overlap (attach an Aura by laying it on its
 * creature). Nothing is saved and no rules are enforced. Click = the usual action (draw, play, tap); right-click =
 * every option; drag cards anywhere.
 */
export default function Playtest({ deck, onClose }: { deck: Deck; onClose: () => void }) {
  const source = useMemo<pt.PlaytestDeck>(
    () => ({ commanders: deck.commanders, mainboard: deck.boards.mainboard, commander: deck.format_rules.commander }),
    [deck],
  );
  const [state, setState] = useState<{ g: Game; past: Game[] }>(() => ({ g: pt.newGame(source), past: [] }));
  const g = state.g;
  const act = useCallback((f: (g: Game) => Game) => setState((s) => {
    const next = f(s.g);
    return next === s.g ? s : { g: next, past: [...s.past.slice(-MAX_UNDO + 1), s.g] };
  }), []);
  const undo = useCallback(() => setState((s) => (s.past.length ? { g: s.past[s.past.length - 1], past: s.past.slice(0, -1) } : s)), []);

  const [menu, setMenu] = useState<Menu | null>(null);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [filter, setFilter] = useState("");
  const [tokenOpen, setTokenOpen] = useState(false);
  const [customToken, setCustomToken] = useState("");
  const [tokens, setTokens] = useState<DeckToken[] | null>(null);
  const [tokensError, setTokensError] = useState("");
  const [hover, setHover] = useState<{ card: PCard; left: boolean } | null>(null);
  const [over, setOver] = useState<Zone | null>(null);
  const [slot, setSlot] = useState<number | null>(null); // where a card dragged over the hand would land
  const [drag, setDrag] = useState<Drag | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<number>>(NONE);
  const [toast, setToast] = useState("");
  const [ptEdit, setPtEdit] = useState<{ id: number; text: string } | null>(null); // the power/toughness being typed
  const clip = useRef<Clip[]>([]);
  const [scale, setScale] = useStoredNumber("dh.playtestScale", 124, 70, 240);
  const [viewScale, setViewScale] = useStoredNumber("dh.playtestViewerScale", 180, 100, 340);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLElement>(null);

  useEffect(() => { root.current?.focus(); }, []);
  // A failed lookup must say so: showing it as "no tokens" hides the problem (e.g. a server running older code).
  const loadTokens = useCallback(() => {
    setTokens(null);
    setTokensError("");
    api.tokens(deck.slug).then((r) => setTokens(r.tokens)).catch((e) => setTokensError((e as Error).message || "The lookup failed."));
  }, [deck.slug]);
  useEffect(loadTokens, [loadTokens]);
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const data = (c: PCard) => (c.token ? undefined : deck.cards?.[c.name]);
  // The selection: cards on the table and in hand (a selected card that went elsewhere drops out).
  const sel = useMemo(() => {
    if (!selected.size) return NONE;
    return new Set([...g.zones.battlefield, ...g.zones.hand].filter((c) => selected.has(c.id)).map((c) => c.id)) as ReadonlySet<number>;
  }, [g, selected]);
  const selCards = () => [...g.zones.battlefield, ...g.zones.hand].filter((c) => sel.has(c.id));
  const say = (text: string) => setToast(text);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 2600);
    return () => clearTimeout(t);
  }, [toast]);
  const isLand = (c: PCard) => !c.token && primaryType(data(c)) === "Land";
  const free = source.commander; // Commander: the first mulligan is free

  // Battlefield geometry: a card's x/y (0..1) spans the room it has to travel, so it can never leave the table.
  const cw = scale;
  const ch = scale * RATIO;
  const travel = { w: Math.max(1, size.w - cw), h: Math.max(1, size.h - ch) };
  const spot = (x: Game) => pt.freeSpot(x, Math.floor(size.w / (cw + 8)), Math.floor(size.h / (ch + 8)));
  const play = (c: PCard) => act((x) => pt.move(x, c.id, "battlefield", "top", spot(x)));
  /** V on a card: a double-faced permanent transforms, anything else turns face down / up. Shift+V: always face down / up. */
  const flip = (id: number, faceDown = false) => act((x) => {
    const c = x.zones.battlefield.find((k) => k.id === id) ?? x.zones.exile.find((k) => k.id === id);
    if (!c) return x;
    return !faceDown && !c.faceDown && pt.zoneOf(x, id) === "battlefield" && isDoubleFaced(data(c)) ? pt.transform(x, id) : pt.turnFaceDown(x, id);
  });

  const newGame = () => { setViewer(null); setState((s) => ({ g: pt.newGame(source), past: [...s.past.slice(-MAX_UNDO + 1), s.g] })); };
  const openViewer = (v: Viewer) => { setFilter(""); setViewer(v); };
  const closeViewer = () => {
    // Searching the whole library reveals its order: shuffle afterwards, as the rules require.
    if (viewer?.zone === "library" && viewer.top == null) act((x) => pt.shuffleLibrary(x));
    setViewer(null);
    root.current?.focus();
  };
  const closeTokens = () => { setTokenOpen(false); root.current?.focus(); };
  const makeToken = (t: pt.TokenSpec) => act((x) => pt.addToken(x, t, spot(x)));
  const lookAtTop = () => {
    const n = Number(prompt("Look at how many cards from the top?", "3"));
    if (Number.isFinite(n) && n > 0) openViewer({ zone: "library", top: Math.floor(n) });
  };

  // ---- dragging: the card follows the pointer; it lands in the zone under it (anywhere on the battlefield) ----
  // While a card is dragged, its ghost is moved by writing its transform directly: a React render per pointer event
  // (the whole table) is what makes dragging feel laggy.
  const live = useRef({ scale, pending: null as (Drag & { x: number; y: number; sx: number; sy: number; active: boolean }) | null, justDragged: false, over: null as Zone | null, slot: null as number | null,
    sel, mouse: null as { x: number; y: number } | null, paste: { at: "", n: 0 },
    box: null as { sx: number; sy: number; base: ReadonlySet<number>; add: boolean; active: boolean } | null,
  });
  live.current.scale = scale;
  live.current.sel = sel;
  const marquee = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const handCards = useRef<HTMLDivElement>(null);
  const placeGhost = () => {
    const p = live.current.pending;
    if (!p || !ghost.current) return;
    const w = live.current.scale;
    ghost.current.style.transform = `translate3d(${p.x - p.fx * w}px, ${p.y - p.fy * w * RATIO}px, 0)`;
  };
  useLayoutEffect(placeGhost, [drag]);
  const zoneAt = (x: number, y: number) => (document.elementFromPoint(x, y)?.closest("[data-zone]") as HTMLElement | null)?.dataset.zone as Zone | undefined;
  /** The position in hand a card dropped at x would take: the number of other hand cards whose middle is left of it. */
  const handSlot = (x: number, dragged: number[]) => {
    let n = 0;
    for (const el of handCards.current?.querySelectorAll<HTMLElement>("[data-card-id]") ?? []) {
      if (dragged.includes(Number(el.dataset.cardId))) continue;
      const r = el.getBoundingClientRect();
      if (r.left + r.width / 2 < x) n++;
    }
    return n;
  };
  useEffect(() => {
    const moveTo = (e: PointerEvent) => {
      live.current.mouse = { x: e.clientX, y: e.clientY };
      const b = live.current.box;
      if (b) {
        // Dragging a box over the table selects every card it touches (on the table and in hand).
        if (!b.active && Math.hypot(e.clientX - b.sx, e.clientY - b.sy) < DRAG_START) return;
        b.active = true;
        const x0 = Math.min(b.sx, e.clientX), x1 = Math.max(b.sx, e.clientX), y0 = Math.min(b.sy, e.clientY), y1 = Math.max(b.sy, e.clientY);
        if (marquee.current) Object.assign(marquee.current.style, { display: "block", left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
        const hit = new Set(b.base);
        for (const el of root.current?.querySelectorAll<HTMLElement>("[data-card-id]") ?? []) {
          const r = el.getBoundingClientRect();
          if (r.left < x1 && r.right > x0 && r.top < y1 && r.bottom > y0) hit.add(Number(el.dataset.cardId));
        }
        const now = live.current.sel;
        if (hit.size !== now.size || [...hit].some((i) => !now.has(i))) { live.current.sel = hit; setSelected(hit); }
        return;
      }
      const p = live.current.pending;
      if (!p) return;
      if (!p.active && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < DRAG_START) return;
      p.x = e.clientX;
      p.y = e.clientY;
      if (!p.active) {
        p.active = true;
        setHover(null);
        setDrag({ card: p.card, fx: p.fx, fy: p.fy, group: p.group });
        if (p.group.length === 1) setSelected(NONE); // dragging a card outside the selection lets go of it
      }
      placeGhost();
      const zone = zoneAt(e.clientX, e.clientY) ?? null;
      if (zone !== live.current.over) { live.current.over = zone; setOver(zone); }
      const at = zone === "hand" ? handSlot(e.clientX, p.group.map((k) => k.card.id)) : null;
      if (at !== live.current.slot) { live.current.slot = at; setSlot(at); }
    };
    const drop = (e: PointerEvent) => {
      const b = live.current.box;
      if (b) {
        live.current.box = null;
        if (marquee.current) marquee.current.style.display = "none";
        if (!b.active && !b.add) setSelected(NONE); // a plain click on the empty table lets go of the selection
        return;
      }
      const p = live.current.pending;
      live.current.pending = null;
      if (!p?.active) return;
      setDrag(null);
      setOver(null);
      setSlot(null);
      live.current.over = null;
      live.current.slot = null;
      live.current.justDragged = true; // the click that follows this release isn't a click on the card
      setTimeout(() => { live.current.justDragged = false; }, 0);
      const zone = e.type === "pointercancel" ? undefined : zoneAt(e.clientX, e.clientY);
      const ids = p.group.map((k) => k.card.id);
      if (zone && zone !== "battlefield") setSelected(NONE); // cards dragged off the table are let go
      if (zone === "battlefield" && field.current) {
        const r = field.current.getBoundingClientRect();
        const w = live.current.scale;
        const h = w * RATIO;
        // Cards dragged together keep their places relative to each other.
        const pos = Object.fromEntries(p.group.map((k) => [k.card.id, {
          x: (e.clientX - r.left - p.fx * w + k.dx) / Math.max(1, r.width - w), y: (e.clientY - r.top - p.fy * h + k.dy) / Math.max(1, r.height - h),
        }]));
        act((x) => pt.moveAll(x, ids, "battlefield", "top", pos));
      } else if (zone === "hand") {
        const at = handSlot(e.clientX, ids);
        act((x) => pt.toHand(x, ids, at));
      } else if (zone) act((x) => pt.moveAll(x, ids, zone, e.shiftKey ? "bottom" : "top"));
    };
    window.addEventListener("pointermove", moveTo);
    window.addEventListener("pointerup", drop);
    window.addEventListener("pointercancel", drop);
    return () => { window.removeEventListener("pointermove", moveTo); window.removeEventListener("pointerup", drop); window.removeEventListener("pointercancel", drop); };
  }, [act]);
  const grab = (e: React.PointerEvent, card: PCard) => {
    if (e.button !== 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    // Grabbing one of several selected cards takes them all along.
    const together = sel.has(card.id) && sel.size > 1 && !withModifier(e);
    const group = !together ? [{ card, dx: 0, dy: 0 }] : selCards().map((c) => {
      const cr = c.id === card.id ? r : root.current?.querySelector(`[data-card-id="${c.id}"]`)?.getBoundingClientRect();
      return { card: c, dx: cr ? cr.left - r.left : 0, dy: cr ? cr.top - r.top : 0 };
    });
    live.current.pending = { card, group, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height, active: false };
  };
  const clicked = (f: () => void) => () => { if (!live.current.justDragged) f(); };
  const startBox = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".pt-card")) return;
    const add = withModifier(e);
    live.current.box = { sx: e.clientX, sy: e.clientY, base: add ? sel : NONE, add, active: false };
  };
  /**
   * A click on a card on the table or in hand. With Shift or Ctrl it joins or leaves the selection. On one of several
   * selected cards it acts on them all (`many`); otherwise it lets go of the selection and does the card's own thing.
   */
  const cardClick = (c: PCard, one: () => void, many: () => void) => (e: React.MouseEvent) => {
    if (live.current.justDragged) return;
    if (withModifier(e)) {
      const next = new Set(sel);
      if (!next.delete(c.id)) next.add(c.id);
      return setSelected(next);
    }
    if (sel.has(c.id) && sel.size > 1) return many();
    if (sel.size) setSelected(NONE);
    one();
  };
  const ptBefore = useRef<{ id: number; text: string; changed: boolean } | null>(null); // the value before the last click on a badge
  const savePT = () => {
    if (ptEdit) act((x) => pt.setPT(x, ptEdit.id, ptEdit.text));
    setPtEdit(null);
  };
  /** The power/toughness badge of a permanent: click to type a new one. Shown for creatures and anything given one. */
  const ptBadge = (c: PCard) => {
    const stop = (e: React.SyntheticEvent) => e.stopPropagation();
    if (ptEdit?.id === c.id) {
      return (
        <input
          className="pt-pt edit" autoFocus value={ptEdit.text} maxLength={9} placeholder="P/T" aria-label={`Power/toughness of ${c.name}`}
          onFocus={(e) => e.target.select()} onPointerDown={stop} onClick={stop} onDoubleClick={stop} onContextMenu={stop}
          onChange={(e) => setPtEdit({ id: c.id, text: e.target.value })}
          onBlur={savePT}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); savePT(); } }}
        />
      );
    }
    const printed = printedPT(c, data(c));
    const shown = c.pt ?? printed;
    if (!shown) return null;
    const numeric = /^-?\d+\/-?\d+$/.test(shown);
    const bump = (delta: number) => act((x) => pt.bumpPT(x, c.id, delta, printed));
    return (
      <span
        className={`pt-pt ${c.pt ? "set" : ""}`} role="button"
        title="Power/toughness: click for +1/+1, Shift-click or right-click for -1/-1, double-click to type one"
        onPointerDown={stop} onDoubleClick={stop}
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail <= 1) {
            ptBefore.current = { id: c.id, text: shown, changed: numeric };
            bump(e.shiftKey ? -1 : 1);
          } else if (e.detail === 2) {
            // The second click of a double-click: take back what the first one added, then open the box.
            const before = ptBefore.current?.id === c.id ? ptBefore.current : { text: shown, changed: false };
            if (before.changed) undo();
            setPtEdit({ id: c.id, text: before.text });
          }
        }}
        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); bump(-1); }}
      >{shown}</span>
    );
  };
  const playAll = (ids: number[]) => act((x) => ids.reduce((y, id) => pt.move(y, id, "battlefield", "top", spot(y)), x));

  // ---- copy and paste: Ctrl+C remembers the selected cards, Ctrl+V puts token copies of them on the table ----
  const copyCards = (cards: PCard[]) => {
    if (!cards.length) return;
    const onField = cards.filter((c) => pt.zoneOf(g, c.id) === "battlefield");
    const minX = Math.min(...onField.map((c) => c.x)), minY = Math.min(...onField.map((c) => c.y));
    let loose = 0; // cards not on the table have no layout to keep: they fan out
    clip.current = cards.map((c) => {
      const d = data(c);
      const o = onField.includes(c) ? { ox: c.x - minX, oy: c.y - minY } : { ox: loose * 0.03, oy: loose++ * 0.03 };
      if (c.token) return { name: c.name, image: c.image, note: c.note, ...o };
      const note = [faceText(c, d).type, printedPT({ ...c, faceDown: false }, d)].filter(Boolean).join(" · "); // as token descriptions read
      return { name: faceText(c, d).name, image: faceImage(c, d) || undefined, note: note || undefined, ...o };
    });
    say(`Copied ${cards.length === 1 ? cards[0].name : `${cards.length} cards`}. Ctrl+V puts ${cards.length === 1 ? "a token copy" : "token copies"} on the table.`);
  };
  const paste = () => {
    const items = clip.current;
    if (!items.length) return;
    const m = live.current.mouse;
    const r = field.current?.getBoundingClientRect();
    const at = m && r && m.x >= r.left && m.x <= r.right && m.y >= r.top && m.y <= r.bottom ? { x: (m.x - r.left - cw / 2) / travel.w, y: (m.y - r.top - ch / 2) / travel.h } : null;
    // Pasting again without moving the pointer steps each batch aside, so copies don't hide each other.
    const key = at ? `${m!.x},${m!.y}` : "";
    const n = live.current.paste.at === key ? live.current.paste.n + 1 : 0;
    live.current.paste = { at: key, n };
    const first = g.nextId;
    act((x) => {
      const base = at ? { x: at.x + n * 0.02, y: at.y + n * 0.02 } : spot(x);
      return items.reduce((y, it) => pt.addToken(y, it, { x: base.x + it.ox, y: base.y + it.oy }), x);
    });
    setSelected(new Set(items.map((_, i) => first + i))); // the copies are selected, ready to drag into place
  };

  // ---- menus ----
  const openMenu = (e: React.MouseEvent, items: Menu["items"]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: Math.min(e.clientX, window.innerWidth - 240), y: Math.min(e.clientY, window.innerHeight - 34 * items.length - 16), items });
  };
  const counterAll = (ids: number[], delta: number) => act((x) => ids.reduce((y, id) => pt.addCounters(y, id, delta), x));
  /** Right-click on one of several selected cards: what can be done to all of them. */
  const groupMenu = (): Menu["items"] => {
    const cards = selCards();
    const ids = cards.map((c) => c.id);
    const onField = g.zones.battlefield.filter((c) => sel.has(c.id));
    const inHand = g.zones.hand.filter((c) => sel.has(c.id)).map((c) => c.id);
    const to = (label: string, z: Zone, where: "top" | "bottom" = "top", sep = false) => ({ label, sep, run: () => { act((x) => pt.moveAll(x, ids, z, where)); setSelected(NONE); } }); // cards sent away are let go
    const items: Menu["items"] = [];
    if (onField.some((c) => !c.tapped)) items.push({ label: "Tap", run: () => act((x) => pt.setTapped(x, ids, true)) });
    if (onField.some((c) => c.tapped)) items.push({ label: "Untap", run: () => act((x) => pt.setTapped(x, ids, false)) });
    if (onField.length) items.push({ label: "Add a counter to each (C)", run: () => counterAll(onField.map((c) => c.id), 1) });
    if (onField.some((c) => c.counters > 0)) items.push({ label: "Remove a counter from each", run: () => counterAll(onField.map((c) => c.id), -1) });
    if (inHand.length) items.push({ label: inHand.length === ids.length ? "Play" : "Play the cards in hand", run: () => playAll(inHand) });
    if (onField.length) items.push(to("Return to hand", "hand", "top", true));
    items.push(to(inHand.length === ids.length ? "Discard" : "Put into the graveyard", "graveyard", "top", !onField.length));
    items.push(to("Exile", "exile"));
    items.push(to("Put on top of the library", "library", "top"));
    items.push(to("Put on the bottom of the library", "library", "bottom"));
    items.push({ label: "Copy (Ctrl+C)", sep: true, run: () => copyCards(cards) });
    items.push({ label: "Clear the selection (Esc)", run: () => setSelected(NONE) });
    items[0] = { ...items[0], label: `${items[0].label} (${ids.length} cards)` };
    return items;
  };
  const cardMenu = (e: React.MouseEvent, c: PCard) => {
    const zone = pt.zoneOf(g, c.id);
    if (!zone) return;
    if (sel.has(c.id) && sel.size > 1) return openMenu(e, groupMenu());
    const to = (label: string, z: Zone, where: "top" | "bottom" = "top", sep = false) => ({ label, sep, run: () => act((x) => pt.move(x, c.id, z, where)) });
    const items: Menu["items"] = [];
    if (zone === "battlefield") {
      items.push({ label: c.tapped ? "Untap" : "Tap", run: () => act((x) => pt.toggleTap(x, c.id)) });
      items.push({ label: "Add a counter (C)", run: () => act((x) => pt.addCounters(x, c.id, 1)) });
      if (c.counters > 0) items.push({ label: "Remove a counter", run: () => act((x) => pt.addCounters(x, c.id, -1)) });
      if (c.counters > 1) items.push({ label: "Remove all counters", run: () => act((x) => pt.addCounters(x, c.id, -c.counters)) });
      items.push({ label: "Set power/toughness…", run: () => setPtEdit({ id: c.id, text: c.pt ?? printedPT(c, data(c)) }) });
      if (c.pt) items.push({ label: `Reset power/toughness${printedPT(c, data(c)) ? ` to ${printedPT(c, data(c))}` : ""}`, run: () => act((x) => pt.setPT(x, c.id, "")) });
      if (isDoubleFaced(data(c))) items.push({ label: c.transformed ? "Transform to the front face (V)" : "Transform to the back face (V)", run: () => act((x) => pt.transform(x, c.id)) });
      items.push({ label: c.faceDown ? "Turn face up (Shift+V)" : "Turn face down (Shift+V)", run: () => act((x) => pt.turnFaceDown(x, c.id)) });
      items.push({ label: "Create a token copy", run: () => act((x) => pt.copyPermanent(x, c.id)) });
      items.push({ label: "Send to back (under other cards)", run: () => act((x) => pt.sendToBack(x, c.id)) });
    }
    let first = items.length > 0;
    const sep = () => { const s = first; first = false; return s; };
    if (zone !== "battlefield") items.push({ label: zone === "hand" || zone === "command" ? "Play" : "Put onto the battlefield", sep: sep(), run: () => play(c) });
    if (zone !== "hand" && !c.token) items.push(to("Return to hand", "hand", "top", sep()));
    if (zone !== "graveyard") items.push(to(c.token ? "Remove token" : zone === "hand" ? "Discard" : "Put into the graveyard", "graveyard", "top", sep()));
    if (!c.token) {
      if (zone !== "exile") items.push(to("Exile", "exile"));
      if (zone !== "exile") items.push({ label: "Exile face down", run: () => act((x) => pt.turnFaceDown(pt.move(x, c.id, "exile"), c.id)) });
      if (zone === "exile") items.push({ label: c.faceDown ? "Turn face up" : "Turn face down", run: () => act((x) => pt.turnFaceDown(x, c.id)) });
      items.push(to("Put on top of the library", "library", "top"));
      items.push(to("Put on the bottom of the library", "library", "bottom"));
      if (c.commander && zone !== "command") items.push(to("Return to the command zone", "command"));
    }
    openMenu(e, items);
  };
  const libraryMenu = (e: React.MouseEvent) => openMenu(e, [
    { label: "Draw a card", run: () => act((x) => pt.draw(x)) },
    { label: "Draw 7", run: () => act((x) => pt.draw(x, 7)) },
    { label: "Look at the top cards…", run: lookAtTop, sep: true },
    { label: "Search the library (then shuffle)", run: () => openViewer({ zone: "library" }) },
    { label: "Shuffle", run: () => act((x) => pt.shuffleLibrary(x)) },
    { label: "Mill a card", run: () => act((x) => pt.mill(x)), sep: true },
  ]);

  // ---- keyboard ----
  // Keys are heard on the window, so they work wherever the focus is (after clicking a card, a button, nothing).
  const onKeyDown = (e: KeyboardEvent) => {
    const handled = () => { e.preventDefault(); e.stopPropagation(); };
    if (e.key === "Escape") {
      if (ptEdit) setPtEdit(null); else if (menu) setMenu(null); else if (tokenOpen) closeTokens(); else if (viewer) closeViewer(); else if (sel.size) setSelected(NONE); else onClose();
      return handled();
    }
    const typing = !!(e.target as HTMLElement | null)?.closest?.("input, textarea, select");
    if (e.key === "Enter" && viewer && !menu && (typing || e.target === document.body || e.target === root.current)) {
      // Enter takes the first match: into the hand, or onto the table with Shift. A library search then ends (and shuffles).
      const c = viewerCards[0];
      if (!c) return;
      if (e.shiftKey) play(c); else act((x) => pt.move(x, c.id, "hand"));
      if (viewer.zone === "library" && viewer.top == null) closeViewer(); else setFilter("");
      return handled();
    }
    if (typing || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "z") { undo(); return handled(); } // Z or Ctrl+Z
    if (viewer || tokenOpen) return;
    if (e.ctrlKey || e.metaKey) {
      // Copy takes the selection, or else the card under the pointer.
      const cards = sel.size ? selCards() : hovered ? [hovered] : [];
      if (k === "c" && cards.length) copyCards(cards);
      else if (k === "v" && clip.current.length) paste();
      else if (k === "a") setSelected(new Set(g.zones.battlefield.map((c) => c.id)));
      else return;
      return handled();
    }
    if (menu) setMenu(null);
    if (k === "d") act((x) => pt.draw(x));
    else if (k === "n") act((x) => pt.nextTurn(x));
    else if (k === "u") act((x) => pt.untapAll(x));
    else if (k === "m") act((x) => pt.mulligan(x, { free }));
    else if (k === "s") act((x) => pt.shuffleLibrary(x));
    else if (k === "r") newGame();
    else if (k === "t") setTokenOpen(true);
    else if (k === "f" || k === "/") openViewer({ zone: "library" });
    else if (k === "g") openViewer({ zone: "graveyard" });
    else if (k === "e") openViewer({ zone: "exile" });
    else if (k === "l") lookAtTop();
    else if (k === "v" && hover) flip(hover.card.id, e.shiftKey);
    // C: a counter on the card under the pointer (Shift+C takes one off); on a selected card, on the whole selection.
    else if (k === "c" && hover) counterAll(sel.has(hover.card.id) ? [...sel] : [hover.card.id], e.shiftKey ? -1 : 1);
    else if ((k === "delete" || k === "backspace") && sel.size) { act((x) => pt.moveAll(x, selCards().map((c) => c.id), "graveyard")); setSelected(NONE); }
    else if (k === " " && !(e.target as HTMLElement | null)?.closest?.("button")) act((x) => pt.nextTurn(x));
    else if (k === "+" || k === "=") act((x) => pt.changeLife(x, 1));
    else if (k === "-") act((x) => pt.changeLife(x, -1));
    else if (k >= "1" && k <= "9") { const c = g.zones.hand[Number(k) - 1]; if (c) handClick(c); }
    else return;
    handled();
  };
  const keyHandler = useRef(onKeyDown);
  keyHandler.current = onKeyDown;
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, []);

  /** Props shared by every card on the table: hover preview, right-click menu and (outside lists) dragging. */
  const cardProps = (c: PCard, draggable = true) => ({
    title: c.name,
    onContextMenu: (e: React.MouseEvent) => cardMenu(e, c),
    onMouseEnter: (e: React.MouseEvent) => { if (!live.current.pending?.active && !live.current.box?.active) setHover({ card: c, left: e.clientX > window.innerWidth * 0.6 }); },
    onMouseLeave: () => setHover(null),
    ...(draggable ? { onPointerDown: (e: React.PointerEvent) => grab(e, c) } : {}),
  });
  const cls = (c: PCard, extra = "") => `pt-card ${c.tapped ? "tapped" : ""} ${c.token ? "token" : ""} ${drag?.group.some((k) => k.card.id === c.id) ? "dragging" : ""} ${sel.has(c.id) ? "selected" : ""} ${extra}`;
  const zoneProps = (zone: Zone) => ({ "data-zone": zone });
  const zoneClass = (zone: Zone) => (over === zone && drag ? " over" : "");

  const lands = g.zones.battlefield.filter(isLand).length;
  const top = (zone: Zone) => g.zones[zone][g.zones[zone].length - 1];
  const q = filter.trim().toLowerCase();
  const matches = (c: PCard) => {
    if (!q) return true;
    const d = data(c);
    return `${c.name}\n${d?.type_line ?? c.note ?? ""}\n${d?.oracle_text ?? ""}`.toLowerCase().includes(q);
  };
  const viewerAll = !viewer ? [] : viewer.zone === "library"
    ? viewer.top != null ? g.zones.library.slice(0, viewer.top) : [...g.zones.library].sort((a, b) => a.name.localeCompare(b.name))
    : [...g.zones[viewer.zone]].reverse(); // piles: newest first
  const viewerCards = viewerAll.filter(matches);
  // While a card is dragged over the hand, a bar marks where it would land (the slots count the other cards).
  const handRest = drag ? g.zones.hand.filter((c) => !drag.group.some((k) => k.card.id === c.id)) : [];
  const insertMark = (c: PCard) => {
    if (slot == null || !handRest.length) return "";
    if (handRest[slot]?.id === c.id) return "insert-before";
    return slot >= handRest.length && handRest[handRest.length - 1].id === c.id ? "insert-after" : "";
  };
  const handClick = (c: PCard) => (g.toBottom > 0 ? act((x) => pt.move(x, c.id, "library", "bottom")) : play(c));
  // The preview follows the hovered card's current state (it may be flipped while the pointer rests on it).
  const hovered = hover ? pt.ZONES.flatMap((z) => g.zones[z]).find((c) => c.id === hover.card.id) ?? null : null;
  const previewCard = hovered && !drag && !viewer && !tokenOpen ? hovered : null; // lists already show cards large
  const previewData = previewCard ? data(previewCard) : undefined;
  const previewImg = previewCard ? faceImage(previewCard, previewData) : null; // face down: you may look at your own card
  const previewText = previewCard ? faceText(previewCard, previewData) : null;

  const pile = (zone: "graveyard" | "exile") => {
    const t = top(zone);
    return (
      <div className={`pt-pile${zoneClass(zone)}`} {...zoneProps(zone)}>
        <div className="pt-pile-label">{pt.ZONE_LABEL[zone]} <b>{g.zones[zone].length}</b></div>
        {t ? <div className={cls(t)} {...cardProps(t)} onClick={clicked(() => openViewer({ zone }))}><Face card={t} data={data(t)} /></div> : <div className="pt-slot" />}
      </div>
    );
  };

  return createPortal(
    <div
      className={`pt${drag ? " is-dragging" : ""}`} ref={root} tabIndex={-1} role="dialog" aria-label={`Playtest ${deck.name}`}
      style={{ "--pt-w": `${scale}px` } as React.CSSProperties}
      onClick={() => menu && setMenu(null)}
      onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}
    >
      <header className="pt-bar">
        <div className="pt-title"><span className="eyebrow">Playtest</span><b>{deck.name}</b></div>
        <span className="pt-stat">Turn <b>{g.turn}</b></span>
        <span className="pt-stat pt-life">
          <button className="btn small ghost" onClick={() => act((x) => pt.changeLife(x, -1))} aria-label="Lose 1 life">−</button>
          <b title="Life total">{g.life}</b>
          <button className="btn small ghost" onClick={() => act((x) => pt.changeLife(x, 1))} aria-label="Gain 1 life">+</button>
        </span>
        {source.commander && g.commanderCasts > 0 && <span className="pt-stat" title="Commander tax: 2 more for each time it was cast from the command zone">Tax <b>+{g.commanderCasts * 2}</b></span>}
        <span className="pt-stat">Lands <b>{lands}</b></span>
        <SizeSlider value={scale} onChange={setScale} min={70} max={240} label="Card size on the table" />
        <span className="spacer" />
        <button className="btn small primary" onClick={() => act((x) => pt.nextTurn(x))} title="Untap, next turn, draw (N)">Next turn</button>
        <button className="btn small" onClick={() => act((x) => pt.draw(x))} title="Draw a card (D)">Draw</button>
        <button className="btn small" onClick={() => act((x) => pt.untapAll(x))} title="Untap everything (U)">Untap</button>
        <button className="btn small" onClick={() => act((x) => pt.mulligan(x, { free }))} title="Shuffle the hand back and draw seven (M)">Mulligan</button>
        <button className="btn small" onClick={() => setTokenOpen(true)} title="Create a token (T)">Tokens</button>
        <button className="btn small" onClick={undo} disabled={!state.past.length} title="Undo (Z)">Undo</button>
        <button className="btn small" onClick={newGame} title="Shuffle up a new game (R)">Restart</button>
        <button className="btn small ghost" onClick={onClose} title="Close (Esc)">Close</button>
      </header>

      {g.toBottom > 0 && (
        <div className="pt-banner">
          Mulligan {g.mulligans}: click <b>{g.toBottom}</b> card{g.toBottom > 1 ? "s" : ""} in your hand to put on the bottom of the library.
        </div>
      )}

      <div className="pt-table">
        <aside className="pt-side">
          {source.commander && (
            <div className={`pt-pile pt-command${zoneClass("command")}`} {...zoneProps("command")}>
              <div className="pt-pile-label">Command zone</div>
              {g.zones.command.length ? g.zones.command.map((c) => (
                <div key={c.id} className={cls(c)} {...cardProps(c)} onClick={clicked(() => play(c))}><Face card={c} data={data(c)} /></div>
              )) : <div className="pt-slot" />}
            </div>
          )}
          <div className={`pt-pile${zoneClass("library")}`} {...zoneProps("library")}>
            <div className="pt-pile-label">Library <b>{g.zones.library.length}</b></div>
            {g.zones.library.length ? (
              <button className="pt-back" onPointerDown={(e) => grab(e, g.zones.library[0])} onClick={clicked(() => act((x) => pt.draw(x)))} onContextMenu={libraryMenu} title="Click to draw, or drag the top card anywhere; right-click to search, look at the top, shuffle or mill" aria-label="Draw a card" />
            ) : <div className="pt-slot" onContextMenu={libraryMenu} />}
          </div>
          {pile("graveyard")}
          {pile("exile")}
        </aside>

        <section className={`pt-field${zoneClass("battlefield")}`} ref={field} {...zoneProps("battlefield")} onPointerDown={startBox}>
          {g.zones.battlefield.length === 0 && (
            <p className="pt-hint pt-field-hint">
              Click a card in your hand to play it, or drag it anywhere on the table; drag it along your hand to reorder. Cards stay where you put them and can overlap, so lay
              an Aura or Equipment on its creature. Click a permanent to tap it; right-click any card for more. Click a counter or a creature's power/toughness to add one (Shift-click to take one off); double-click the power/toughness to type it. Drag a box over cards (or Shift-click them) to
              select several, then drag, click or right-click one to act on them all.
              <span className="pt-keys">
                Keys: <kbd>N</kbd>/<kbd>Space</kbd> next turn · <kbd>D</kbd> draw · <kbd>1</kbd>–<kbd>9</kbd> play from hand · <kbd>U</kbd> untap · <kbd>F</kbd> search library ·{" "}
                <kbd>G</kbd> graveyard · <kbd>E</kbd> exile · <kbd>L</kbd> look at top · <kbd>V</kbd> flip the card under the pointer (<kbd>Shift</kbd>+<kbd>V</kbd> face down) · <kbd>C</kbd> counter on it (<kbd>Shift</kbd>+<kbd>C</kbd> removes) · <kbd>T</kbd> tokens · <kbd>S</kbd> shuffle · <kbd>M</kbd> mulligan · <kbd>+</kbd>/<kbd>−</kbd> life ·{" "}
                 <kbd>Ctrl</kbd>+<kbd>C</kbd>/<kbd>V</kbd> copy and paste (token copies) · <kbd>Ctrl</kbd>+<kbd>A</kbd> select the table · <kbd>Del</kbd> selection to the graveyard · <kbd>Z</kbd> undo · <kbd>R</kbd> restart · <kbd>Esc</kbd> close
              </span>
            </p>
          )}
          {g.zones.battlefield.map((c, i) => (
            <div
              key={c.id} data-card-id={c.id} className={cls(c, "on-field")} {...cardProps(c)}
              style={{ left: c.x * travel.w, top: c.y * travel.h, zIndex: i + 1 }}
              onClick={cardClick(c, () => act((x) => pt.toggleTap(x, c.id)), () => act((x) => pt.setTapped(x, [...sel], !c.tapped)))}
            >
              <Face card={c} data={data(c)} onCounter={(d) => act((x) => pt.addCounters(x, c.id, d))}>{ptBadge(c)}</Face>
            </div>
          ))}
        </section>
      </div>

      <footer className={`pt-hand${zoneClass("hand")}`} {...zoneProps("hand")}>
        <div className="pt-pile-label" title="Cards in hand">Hand <b>{g.zones.hand.length}</b></div>
        <div className="pt-hand-cards" ref={handCards}>
          {g.zones.hand.map((c) => (
            <div key={c.id} data-card-id={c.id} className={cls(c, insertMark(c))} {...cardProps(c)} onClick={g.toBottom > 0 ? clicked(() => handClick(c)) : cardClick(c, () => handClick(c), () => playAll(g.zones.hand.filter((k) => sel.has(k.id)).map((k) => k.id)))}><Face card={c} data={data(c)} /></div>
          ))}
          {g.zones.hand.length === 0 && <p className="pt-hint">No cards in hand.</p>}
        </div>
      </footer>

      {previewCard && (
        <div className={`pt-preview ${hover?.left ? "left" : ""}`}>
          {previewImg ? <img src={previewImg} alt={previewCard.name} /> : (
            <div className="pt-card-text big"><b>{previewText?.name}</b><span>{previewText?.type}</span><p>{previewData?.oracle_text}</p></div>
          )}
          {(previewCard.faceDown || previewCard.transformed || (isDoubleFaced(previewData) && pt.zoneOf(g, previewCard.id) === "battlefield")) && (
            <div className="pt-preview-note">
              {previewCard.faceDown ? "Face down: only you can see this. Shift+V turns it face up." : previewCard.transformed ? "Back face. V transforms it back." : "Double-faced. V transforms it."}
            </div>
          )}
        </div>
      )}

      {drag && (
        <div ref={ghost} className={`pt-ghost ${slot != null ? "over-hand" : ""}`}>
          {drag.group.map((k) => (
            <div key={k.card.id} className={`pt-card ${k.card.tapped ? "tapped" : ""}`} style={{ left: k.dx, top: k.dy }}><Face card={k.card} data={data(k.card)} /></div>
          ))}
        </div>
      )}
      <div ref={marquee} className="pt-marquee" />
      {toast && <div className="pt-toast" role="status">{toast}</div>}

      {viewer && (
        <div className="pt-viewer-backdrop" onClick={closeViewer}>
          <div className="pt-viewer" onClick={(e) => { e.stopPropagation(); setMenu(null); }} style={{ "--pt-w": `${viewScale}px` } as React.CSSProperties}>
            <div className="pt-viewer-head">
              <b>{viewer.zone === "library" && viewer.top != null ? `Top ${Math.min(viewer.top, g.zones.library.length)} of the library` : pt.ZONE_LABEL[viewer.zone]}</b>
              <input
                className="pt-filter" autoFocus value={filter} onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter by name, type or rules text… Enter takes the first match" aria-label="Filter cards"
              />
              <span className="muted small">{viewerCards.length}{q ? ` of ${viewerAll.length}` : ""} card{viewerAll.length === 1 ? "" : "s"}</span>
              <span className="spacer" />
              <SizeSlider value={viewScale} onChange={setViewScale} min={100} max={340} label="Card size in this list" />
              <button className="btn small" onClick={closeViewer}>Done</button>
            </div>
            <div className="muted small pt-viewer-note">
              {viewer.zone === "library" && viewer.top == null ? "Click a card to move it. The library is shuffled when you close this."
                : viewer.zone === "library" ? "Top card first. Click a card to move it (top, bottom, hand…)." : "Newest first. Click a card to move it."}
              {" "}Enter puts the first card into your hand, Shift+Enter onto the table; Esc closes.
            </div>
            <div className="pt-viewer-cards">
              {viewerCards.map((c) => (
                <div key={c.id} className={cls(c, c === viewerCards[0] && q ? "first" : "")} {...cardProps(c, false)} onClick={(e) => cardMenu(e, c)}><Face card={c} data={data(c)} /></div>
              ))}
              {viewerCards.length === 0 && <p className="pt-hint">{q ? "No cards match." : "Empty."}</p>}
            </div>
          </div>
        </div>
      )}

      {tokenOpen && (
        <div className="pt-viewer-backdrop" onClick={closeTokens}>
          <div className="pt-viewer pt-tokens" onClick={(e) => e.stopPropagation()} style={{ "--pt-w": `${viewScale}px` } as React.CSSProperties}>
            <div className="pt-viewer-head">
              <b>Tokens</b>
              <span className="muted small">Click a token to put one on the table (click again for more).</span>
              <span className="spacer" />
              <SizeSlider value={viewScale} onChange={setViewScale} min={100} max={340} label="Card size in this list" />
              <button className="btn small" onClick={closeTokens}>Done</button>
            </div>
            <div className="pt-viewer-cards">
              {tokens === null && !tokensError && <p className="pt-hint">Looking up this deck's tokens…</p>}
              {tokensError && (
                <p className="pt-hint">
                  Couldn't look up this deck's tokens: {tokensError}{" "}
                  <button type="button" className="btn small" onClick={loadTokens}>Try again</button>
                  <br />You can still make any token below.
                </p>
              )}
              {tokens?.map((t) => {
                const note = [t.type_line?.replace(/^Token\s+/, ""), t.power != null ? `${t.power}/${t.toughness}` : ""].filter(Boolean).join(" · ");
                return (
                  <button key={t.scryfall_id ?? t.name + note} className="pt-token-pick" title={`Made by: ${t.from.join(", ")}`} onClick={() => makeToken({ name: t.name, image: t.image, note })}>
                    <div className="pt-card token"><Face card={{ id: 0, name: t.name, tapped: false, counters: 0, x: 0, y: 0, token: true, image: t.image ?? undefined, note }} /></div>
                    <span className="pt-token-from">{t.from.join(", ")}</span>
                  </button>
                );
              })}
              {tokens?.length === 0 && <p className="pt-hint">Scryfall lists no tokens for this deck's cards. Make any token below.</p>}
            </div>
            <form
              className="pt-token-custom"
              onSubmit={(e) => { e.preventDefault(); if (customToken.trim()) { makeToken({ name: customToken }); setCustomToken(""); } }}
            >
              <input value={customToken} onChange={(e) => setCustomToken(e.target.value)} placeholder="Any other token, e.g. Treasure or 2/2 Zombie" aria-label="Custom token name" />
              <button className="btn small" type="submit">Create</button>
            </form>
          </div>
        </div>
      )}

      {menu && (
        <div className="pt-menu" style={{ left: menu.x, top: Math.max(8, menu.y) }} role="menu">
          {menu.items.map((it) => (
            <button key={it.label} role="menuitem" className={it.sep ? "sep" : ""} onClick={(e) => { e.stopPropagation(); setMenu(null); it.run(); }}>{it.label}</button>
          ))}
        </div>
      )}
    </div>,
    document.body,
  );
}
