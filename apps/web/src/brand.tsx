/* Visual identity: the Deck Helper mark, mana pips, the 100-card count ring and line icons. */

export const MANA: Record<string, { name: string; fill: string; ink: string }> = {
  W: { name: "White", fill: "#f1e7c9", ink: "#3b3324" },
  U: { name: "Blue", fill: "#4b93d1", ink: "#0b1e33" },
  B: { name: "Black", fill: "#5d5257", ink: "#f1e7c9" },
  R: { name: "Red", fill: "#d9573d", ink: "#2a0d07" },
  G: { name: "Green", fill: "#3f955a", ink: "#08200f" },
  C: { name: "Colorless", fill: "#b9b3a7", ink: "#24221e" },
};
const ORDER = ["W", "U", "B", "R", "G"];

/**
 * Chart fills per card color, in stacking order: the mana colors with black and colorless lifted apart so they read
 * on the dark surface, plus M (multicolor, card-frame gold). `ink` is for text printed on the fill.
 */
export const CHART_COLORS: Record<string, { name: string; fill: string; ink: string }> = {
  W: MANA.W,
  U: MANA.U,
  B: { name: "Black", fill: "#6b5f66", ink: "#f1e7c9" },
  R: MANA.R,
  G: MANA.G,
  M: { name: "Multicolor", fill: "#e0a92e", ink: "#2a1c02" },
  C: { name: "Colorless", fill: "#8f96a3", ink: "#14161a" },
};

/** The mark: a card frame holding the five colors of mana, arranged as on the back of a Magic card. */
export function Mark({ size = 28 }: { size?: number }) {
  const pts = ORDER.map((c, i) => {
    const a = (-90 + i * 72) * (Math.PI / 180);
    return { c, x: 16 + Math.cos(a) * 6.4, y: 17 + Math.sin(a) * 6.4 };
  });
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="mark">
      <defs>
        <linearGradient id="dh-brass" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f0cf8a" />
          <stop offset="1" stopColor="#b97a3c" />
        </linearGradient>
      </defs>
      <rect x="5" y="2.5" width="22" height="29" rx="3.2" fill="#15161b" stroke="url(#dh-brass)" strokeWidth="1.6" transform="rotate(-6 16 17)" />
      <circle cx="16" cy="17" r="9.2" fill="none" stroke="url(#dh-brass)" strokeWidth="0.8" opacity="0.6" />
      {pts.map((p) => (
        <circle key={p.c} cx={p.x} cy={p.y} r="2.35" fill={MANA[p.c].fill} />
      ))}
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      <Mark size={30} />
      <span>
        Deck <em>Helper</em>
      </span>
    </span>
  );
}

/** Mana font class for one symbol token from a cost string: "U" -> ms-u, "2/W" -> ms-2w, "U/P" -> ms-up, "T" -> ms-tap. */
export function symbolClass(token: string): string {
  const t = token.toUpperCase();
  if (t === "T") return "ms-tap";
  if (t === "Q") return "ms-untap";
  if (t === "∞") return "ms-infinity";
  if (t === "½") return "ms-1-2";
  return "ms-" + t.toLowerCase().replace(/\//g, "");
}

/** One mana symbol, drawn like it is on the card (Mana font, MIT, bundled). */
export function ManaSymbol({ token, size = 16, shadow }: { token: string; size?: number; shadow?: boolean }) {
  const shade = shadow ?? size >= 14;
  return <i className={`ms ${symbolClass(token)} ms-cost${shade ? " ms-shadow" : ""} mana-sym`} style={{ fontSize: size }} aria-hidden="true" />;
}

/** A deck's color identity as card-style mana symbols (colorless decks show the colorless symbol). */
export function ManaPips({ colors, size = 14 }: { colors: string; size?: number; letters?: boolean }) {
  const list = colors ? ORDER.filter((c) => colors.includes(c)) : ["C"];
  return (
    <span className="pips" role="img" aria-label={list.map((c) => MANA[c].name).join(", ")}>
      {list.map((c) => <ManaSymbol key={c} token={c} size={size} />)}
    </span>
  );
}

/** A mana cost like "{2}{U}{U}" or "{1}{R} // {3}{U}" rendered as symbols. */
export function ManaCost({ cost, size = 15 }: { cost?: string | null; size?: number }) {
  if (!cost) return null;
  const faces = cost.split(" // ");
  return (
    <span className="mana-cost" role="img" aria-label={cost}>
      {faces.map((f, i) => (
        <span key={i} className="mana-face">
          {i > 0 && <span className="mana-sep">//</span>}
          {Array.from(f.matchAll(/\{([^}]+)\}/g)).map((m, j) => <ManaSymbol key={j} token={m[1]} size={size} />)}
        </span>
      ))}
    </span>
  );
}

/** CSS gradient made of a deck's colors, for accents (header rule, sidebar edge). */
export function identityGradient(colors: string, angle = 90): string {
  const list = colors ? ORDER.filter((c) => colors.includes(c)) : ["C"];
  const stops = list.length === 1 ? [list[0], list[0]] : list;
  return `linear-gradient(${angle}deg, ${stops.map((c, i) => `${MANA[c].fill} ${(i / (stops.length - 1)) * 100}%`).join(", ")})`;
}

/** Progress toward a legal deck size: brass while filling, green when legal, amber when over an exact size. */
export function CountRing({ count, target = 100, exact = true, size = 40, label = true }: { count: number; target?: number; exact?: boolean; size?: number; label?: boolean }) {
  const r = 15.5;
  const c = 2 * Math.PI * r;
  const frac = Math.min(count / target, 1);
  const state = count === target || (!exact && count > target) ? "exact" : count > target ? "over" : "under";
  return (
    <span className={`ring ring-${state}`} style={{ width: size, height: size }} title={`${count} / ${target} cards`}>
      <svg viewBox="0 0 36 36" width={size} height={size} aria-hidden="true">
        <circle cx="18" cy="18" r={r} className="ring-track" />
        <circle cx="18" cy="18" r={r} className="ring-fill" strokeDasharray={`${frac * c} ${c}`} transform="rotate(-90 18 18)" />
      </svg>
      {label && <span className="ring-label">{count}</span>}
    </span>
  );
}

const ICONS: Record<string, string> = {
  cards: "M5 4h9a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm12 2.5 2.6.7a1 1 0 0 1 .7 1.2l-3 11.2",
  blocks: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM15 14.5l2.5-2.5 2.5 2.5-2.5 2.5z",
  analyze: "M4 20V10m5.3 10V4m5.4 16v-7M20 20v-4M3 20h18",
  recommend: "M12 3l1.8 4.9L19 9.7l-4.1 3.2 1.4 5.1L12 15.2 7.7 18l1.4-5.1L5 9.7l5.2-1.8z",
  history: "M12 7v5l3 2M4.6 9A8 8 0 1 1 4 12M4 4v5h5",
  publish: "M12 15V4m0 0L8 8m4-4 4 4M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4",
  agent: "M12 3v3m0 12v3M3 12h3m12 0h3M6.3 6.3l2.1 2.1m7.2 7.2 2.1 2.1m0-11.4-2.1 2.1m-7.2 7.2-2.1 2.1M12 9.5A2.5 2.5 0 1 1 12 14.5 2.5 2.5 0 0 1 12 9.5z",
  combos: "M7.5 8.5a3.5 3.5 0 1 0 0 7c2.5 0 3.5-2 4.5-3.5s2-3.5 4.5-3.5a3.5 3.5 0 1 1 0 7c-2.5 0-3.5-2-4.5-3.5S10 8.5 7.5 8.5z",
  plus: "M12 5v14M5 12h14",
  more: "M4.5 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M10.5 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M16.5 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0",
  chevron: "M9 6l6 6-6 6",
  scan: "M4 8V6a2 2 0 0 1 2-2h2m8 0h2a2 2 0 0 1 2 2v2m0 8v2a2 2 0 0 1-2 2h-2m-8 0H6a2 2 0 0 1-2-2v-2M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6z",
  copy: "M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  play: "M7 4.5v15l12-7.5z",
  trash: "M5 7h14M10 11v6m4-6v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3",
};

export function Icon({ name, size = 16 }: { name: keyof typeof ICONS | string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="icon">
      <path d={ICONS[name] || ""} />
    </svg>
  );
}

/** Rules text with {T}, {2}{U}, {E}… drawn as symbols, the way the card prints it. */
export function OracleText({ text, size = 15 }: { text?: string | null; size?: number }) {
  if (!text) return null;
  const parts = text.split(/(\{[^}]+\})/g);
  return (
    <>
      {parts.map((p, i) =>
        /^\{[^}]+\}$/.test(p) ? <ManaSymbol key={i} token={p.slice(1, -1)} size={size} shadow={false} /> : <span key={i}>{p}</span>,
      )}
    </>
  );
}
