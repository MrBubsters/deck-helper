import { useEffect, useState } from "react";
import type { FormatInfo } from "../types";
import { Mark } from "../brand";
import { api } from "../api";
import { useToast } from "./Toast";
import CardNameInput from "./CardNameInput";

type Mode = "new" | "url" | "text";

export default function NewDeckDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (slug: string) => void }) {
  const [mode, setMode] = useState<Mode>("new");
  const [name, setName] = useState("");
  const [format, setFormat] = useState("commander");
  const [formats, setFormats] = useState<FormatInfo[]>([]);
  useEffect(() => { api.formats().then(setFormats).catch(() => setFormats([])); }, []);
  const isCmd = formats.find((f) => f.id === format)?.commander ?? true;
  const [commander, setCommander] = useState("");
  const [partner, setPartner] = useState("");
  const [notes, setNotes] = useState("");
  const [fromAverage, setFromAverage] = useState(false);
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async () => {
    setBusy(true);
    try {
      let r: { slug: string };
      if (mode === "new") {
        if (!name.trim()) throw new Error("Give the deck a name");
        const commanders = isCmd ? [commander, partner].map((s) => s.trim()).filter(Boolean) : [];
        r = await api.createDeck({ name: name.trim(), format, commanders, notes, from_average: isCmd && format === "commander" && fromAverage });
      } else if (mode === "url") {
        if (!url.trim()) throw new Error("Paste a deck URL");
        r = await api.importUrl({ url: url.trim(), name: name.trim() || undefined });
      } else {
        if (!name.trim()) throw new Error("Give the deck a name");
        if (!text.trim()) throw new Error("Paste the decklist");
        r = await api.importText({
          text,
          name: name.trim(),
          format,
          source_url: sourceUrl.trim() || undefined,
          commanders: isCmd && commander.trim() ? [commander.trim()] : undefined,
        });
      }
      toast.info("Deck ready");
      onCreated(r.slug);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="New or imported deck" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title"><Mark size={26} /> <span>Start a deck</span></div>
        <div className="tabs">
          {(["new", "url", "text"] as Mode[]).map((m) => (
            <button key={m} className={`tab ${mode === m ? "active" : ""}`} onClick={() => setMode(m)}>
              {m === "new" ? "New deck" : m === "url" ? "Import URL" : "Paste list"}
            </button>
          ))}
        </div>

        {mode === "url" && (
          <>
            <label>
              Deck URL
              <input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://archidekt.com/decks/123456/..." />
            </label>
            <p className="muted small">
              Archidekt links import directly. Moxfield has no public API: open the deck on Moxfield → Export → copy the text and
              use <b>Paste list</b> (put the Moxfield URL in the source field so you can publish back later).
            </p>
            <label>
              Name (optional)
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="keeps the host's name if blank" />
            </label>
          </>
        )}

        {mode !== "url" && (
          <label>
            Deck name
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Krenko Goblins" />
          </label>
        )}

        {mode !== "url" && (
          <label>
            Format
            <select value={format} onChange={(e) => setFormat(e.target.value)}>
              {(formats.length ? formats : [{ id: "commander", label: "Commander" } as FormatInfo]).map((f) => (
                <option key={f.id} value={f.id}>{f.label}</option>
              ))}
            </select>
          </label>
        )}

        {mode === "new" && (
          <>
            {isCmd && (<>
            <label>
              Commander
              <CardNameInput value={commander} onChange={setCommander} placeholder="Krenko, Mob Boss" commandersOnly />
            </label>
            <label>
              Partner / background (optional)
              <CardNameInput value={partner} onChange={setPartner} placeholder="" commandersOnly />
            </label>
            </>)}
            <label>
              Plan / notes
              <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Win cons, key synergies, bracket, budget…" />
            </label>
            {format === "commander" && <label className="row">
              <input type="checkbox" checked={fromAverage} onChange={(e) => setFromAverage(e.target.checked)} />
              Seed with EDHREC's average deck (a generic skeleton to reshape)
            </label>}
          </>
        )}

        {mode === "text" && (
          <>
            <label>
              Decklist
              <textarea
                rows={10}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={"Commander\n1 Krenko, Mob Boss\n\nDeck\n1 Sol Ring\n12 Mountain\n\nMaybeboard\n1 Goblin Lackey"}
              />
            </label>
            {isCmd && (
              <label>
                Commander (if the list has no “Commander” section)
                <CardNameInput value={commander} onChange={setCommander} placeholder="Taken out of the 99 automatically" commandersOnly />
              </label>
            )}
            <label>
              Source URL (optional, e.g. the Moxfield link)
              <input value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://moxfield.com/decks/..." />
            </label>
          </>
        )}

        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={submit} disabled={busy}>
            {busy ? "Working…" : mode === "new" ? "Create" : "Import"}
          </button>
        </div>
      </div>
    </div>
  );
}
