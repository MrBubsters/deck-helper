import type { Card } from "./types";

export const TYPE_ORDER = ["Commander", "Creature", "Planeswalker", "Battle", "Instant", "Sorcery", "Artifact", "Enchantment", "Land", "Other"];

/**
 * The group a card is shown under (front face). Lands always go under Land, even artifact lands (Darksteel Citadel)
 * and land creatures (Dryad Arbor), matching the deck's land count; other types follow TYPE_ORDER.
 */
export function primaryType(card?: Card | null): string {
  const tl = (card?.type_line || "").split("//")[0];
  if (tl.includes("Land")) return "Land";
  for (const t of TYPE_ORDER) if (t !== "Commander" && t !== "Other" && tl.includes(t)) return t;
  return "Other";
}

export function money(v: number | null | undefined): string {
  return v == null ? "—" : `$${v.toFixed(2)}`;
}

export const COLOR_NAMES: Record<string, string> = { W: "White", U: "Blue", B: "Black", R: "Red", G: "Green", C: "Colorless" };

export function ago(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return d.toLocaleDateString();
}

export function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t: ReturnType<typeof setTimeout> | undefined;
  return (...a: A) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

type CoverLike = { slug: string; cover?: { card: string } | { url: string } | { upload: string } | null };

/**
 * The image to show for a deck's cover. Links and uploads come from the deck's `cover`; for a chosen card or the
 * default, the caller passes that art (`fallback`: the deck list's commander_art, or the card's art_crop).
 */
export function coverImage(d: CoverLike, fallback: string | null | undefined): string | null {
  if (d.cover && "url" in d.cover) return d.cover.url;
  if (d.cover && "upload" in d.cover) return `/api/decks/${encodeURIComponent(d.slug)}/cover?v=${encodeURIComponent(d.cover.upload)}`;
  return fallback ?? null;
}

let browserFont: number | null = null;
/**
 * The browser's default font size in px (the user's setting; 16 unless changed). The app pins its own root size,
 * so views that should follow the user's setting size themselves from this (CSS: `font-size: medium`).
 */
export function browserFontPx(): number {
  if (browserFont) return browserFont;
  try {
    const el = document.createElement("div");
    el.style.cssText = "position:absolute;visibility:hidden;font-size:medium";
    document.body.appendChild(el);
    browserFont = parseFloat(getComputedStyle(el).fontSize) || 16;
    el.remove();
  } catch {
    return 16;
  }
  return browserFont;
}
