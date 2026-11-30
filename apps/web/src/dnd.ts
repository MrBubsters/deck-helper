import type { Board } from "./types";

/** Where a dragged card came from: a deck board, or the Scryfall search panel. */
export type DragSource = Board | "commanders" | "search";
export interface DragPayload {
  name: string;
  from: DragSource;
}

const MIME = "application/x-deck-helper-card";

/** Props to spread on an element to make it a drag source for one card. */
export function dragSource(name: string, from: DragSource) {
  return {
    draggable: true as const,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(MIME, JSON.stringify({ name, from } satisfies DragPayload));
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
