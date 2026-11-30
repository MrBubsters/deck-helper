import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Deck } from "../types";
import { useToast } from "./Toast";

/** Popover for the deck's cover art: link an image, upload one, or go back to the default. */
export default function CoverPicker({ deck, onChanged, onClose }: { deck: Deck; onChanged: () => void; onClose: () => void }) {
  const [url, setUrl] = useState(deck.cover && "url" in deck.cover ? deck.cover.url : "");
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const toast = useToast();

  useEffect(() => {
    const onDoc = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [onClose]);

  const act = async (p: Promise<unknown>) => {
    setBusy(true);
    try {
      await p;
      onChanged();
      onClose();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const upload = (f: File | undefined) => f && act(api.uploadCover(deck.slug, f));

  const current = !deck.cover ? "Default (commander or most-played card)" : "card" in deck.cover ? `Card: ${deck.cover.card}` : "url" in deck.cover ? "Linked image" : "Uploaded image";

  return (
    <div
      ref={box}
      className={`cover-picker ${over ? "over" : ""}`}
      onDragOver={(e) => { if (Array.from(e.dataTransfer.types).includes("Files")) { e.preventDefault(); e.stopPropagation(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        const f = e.dataTransfer.files?.[0];
        if (!f) return;
        e.preventDefault();
        e.stopPropagation(); // don't let the page-level card drop handler treat it as a card
        setOver(false);
        upload(f);
      }}
    >
      <div className="eyebrow">Cover art</div>
      <div className="small muted">Now: {current}</div>
      <form className="row gap" onSubmit={(e) => { e.preventDefault(); if (url.trim()) act(api.setCover(deck.slug, { url: url.trim() })); }}>
        <input className="grow" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Image link (https://…)" />
        <button className="btn small primary" disabled={busy || !url.trim()}>Use link</button>
      </form>
      <div className="row gap">
        <button className="btn small" disabled={busy} onClick={() => fileRef.current?.click()}>Upload image…</button>
        <span className="small muted">or drop a file here (PNG, JPEG, WebP, GIF; max 8 MB)</span>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => upload(e.target.files?.[0])} />
      </div>
      <div className="small muted">To use a card's art, open the card in the Cards tab and choose “Use as deck art”.</div>
      {deck.cover && <button className="btn small ghost" disabled={busy} onClick={() => act(api.setCover(deck.slug, null))}>Reset to default</button>}
    </div>
  );
}
