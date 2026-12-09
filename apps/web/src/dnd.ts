import { useEffect } from "react";
import { api } from "./api";
import { useToast } from "./components/Toast";
import type { Board } from "./types";

/** Where a dragged card came from: a deck board, or the Scryfall search panel. */
export type DragSource = Board | "commanders" | "search";
export interface DragPayload {
  name: string;
  from: DragSource;
  /** The block the card was dragged out of (Blocks tab, or Cards grouped by block). */
  block?: string;
}

const MIME = "application/x-deck-helper-card";

/** Props to spread on an element to make it a drag source for one card. */
export function dragSource(name: string, from: DragSource, block?: string) {
  return {
    draggable: true as const,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(MIME, JSON.stringify({ name, from, ...(block ? { block } : {}) } satisfies DragPayload));
      e.dataTransfer.setData("text/plain", name);
      e.dataTransfer.effectAllowed = "copyMove";
    },
  };
}

export function hasCardDrag(e: React.DragEvent) {
  return Array.from(e.dataTransfer.types).includes(MIME);
}

export function readDrag(e: React.DragEvent): DragPayload | null {
  try {
    const raw = e.dataTransfer.getData(MIME);
    return raw ? (JSON.parse(raw) as DragPayload) : null;
  } catch {
    return null;
  }
}

/** True for drags that carry something we might resolve: our own cards, or a link/image/text from another page. */
export function acceptsDrag(e: React.DragEvent) {
  const t = Array.from(e.dataTransfer.types);
  return t.includes(MIME) || t.includes("text/uri-list") || t.includes("text/html") || t.includes("text/plain");
}

/** URLs in an external drop (a Scryfall image or link dragged from another tab): uri-list, plain text and html img/a. */
export function externalUrls(e: React.DragEvent): string[] {
  const out: string[] = [];
  const dt = e.dataTransfer;
  for (const line of dt.getData("text/uri-list").split(/\r?\n/)) if (line && !line.startsWith("#")) out.push(line.trim());
  const plain = dt.getData("text/plain").trim();
  if (/^https?:\/\//i.test(plain)) out.push(plain);
  const html = dt.getData("text/html");
  if (html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("a[href], img[src]").forEach((el) => out.push(el.getAttribute("href") || el.getAttribute("src") || ""));
  }
  return Array.from(new Set(out.filter(Boolean)));
}

/** Plain text that is not a URL, e.g. a card name selected and dragged from a page. */
export function externalText(e: React.DragEvent): string {
  const plain = e.dataTransfer.getData("text/plain").trim();
  return plain && !/^https?:\/\//i.test(plain) && plain.length < 100 && !plain.includes("\n") ? plain : "";
}

/**
 * The card a drop carries: one of ours (with its source), or a card from another page ("external": a Scryfall/EDHREC
 * image or link resolved by the server, else a dragged card name). Reads the drag data before awaiting, as the
 * browser empties it after the event. null when nothing usable was dropped.
 */
export async function droppedCard(e: React.DragEvent): Promise<{ name: string; from: DragSource | "external"; block?: string; resolved?: boolean } | null> {
  const p = readDrag(e);
  if (p) return p;
  const urls = externalUrls(e);
  const text = externalText(e);
  const card = urls.length ? await api.resolveDrop(urls).catch(() => null) : null;
  // resolved: a dropped link/image named a card on Scryfall; otherwise the dropped text is taken as a card name.
  if (card) return { name: card.name, from: "external", resolved: true };
  return text ? { name: text, from: "external", resolved: false } : null;
}

/**
 * While mounted: a link, image or text dropped anywhere no drop zone took it must not navigate the page away
 * (the browser's default); show `message` instead.
 */
export function useStrayDropGuard(message: string) {
  const toast = useToast();
  useEffect(() => {
    const over = (e: DragEvent) => {
      if (Array.from(e.dataTransfer?.types ?? []).some((t) => t === "text/uri-list" || t === "text/html" || t === "text/plain")) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      toast.error(message);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", drop); };
  }, [message, toast]);
}

/** Drop-zone props for one block: highlights while a card hovers, then hands the dropped card to `onCard`. */
export function blockDropZone(
  over: boolean,
  setOver: (v: boolean) => void,
  onCard: (card: { name: string; from: DragSource | "external"; block?: string }, move: boolean) => void,
  onMiss: () => void,
) {
  return {
    onDragOver: (e: React.DragEvent) => {
      if (!acceptsDrag(e)) return;
      e.preventDefault();
      e.stopPropagation(); // the block, not the board around it, takes the drop
      if (!over) setOver(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
    },
    onDrop: async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      const move = e.shiftKey; // Shift: take it out of the block it came from
      const card = await droppedCard(e);
      if (card) onCard(card, move);
      else onMiss();
    },
  };
}
