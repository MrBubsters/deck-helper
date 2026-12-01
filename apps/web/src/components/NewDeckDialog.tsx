import { useEffect, useRef, useState } from "react";
import type { FormatInfo } from "../types";
import { Icon, Mark } from "../brand";
import { agentApi, api } from "../api";
import { addToDecklist, photoDataUrl } from "../util";
import { useToast } from "./Toast";
import CardNameInput from "./CardNameInput";

type Mode = "new" | "url" | "text" | "photo";
const MODE_LABEL: Record<Mode, string> = { new: "New deck", url: "Import URL", text: "Paste list", photo: "From photos" };

interface Photo {
  id: number;
  url: string;
  status: "reading" | "done" | "error";
  count?: number;
  error?: string;
}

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

  // Photo import: each photo is read by the server and its cards are added to the decklist text, which stays editable.
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [unsure, setUnsure] = useState<string[]>([]);
  const [notFound, setNotFound] = useState<string[]>([]);
  const [unreadable, setUnreadable] = useState(0);
  const [agentAvailable, setAgentAvailable] = useState(true);
  const nextId = useRef(1);
  const cameraInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);
  useEffect(() => { agentApi.status().then((s) => setAgentAvailable(s.available)).catch(() => setAgentAvailable(false)); }, []);
  const reading = photos.some((p) => p.status === "reading");

  const addFiles = (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      const id = nextId.current++;
      const url = URL.createObjectURL(file);
      urls.current.push(url);
      setPhotos((ps) => [...ps, { id, url, status: "reading" }]);
      const settle = (patch: Partial<Photo>) => setPhotos((ps) => ps.map((p) => (p.id === id ? { ...p, ...patch } : p)));
      photoDataUrl(file)
        .catch(() => { throw new Error("This image could not be opened. Use a JPEG or PNG photo."); })
        .then((image) => api.scan(image))
        .then((r) => {
          setText((t) => addToDecklist(t, r.cards));
          setUnsure((u) => [...new Set([...u, ...r.cards.filter((c) => !c.certain).map((c) => c.name)])]);
          setNotFound((n) => [...n, ...r.not_found.map((x) => (x.qty > 1 ? `${x.read_as} ×${x.qty}` : x.read_as))]);
          setUnreadable((n) => n + r.unreadable);
          settle({ status: "done", count: r.cards.reduce((n, c) => n + c.qty, 0) });
        })
        .catch((e: Error) => settle({ status: "error", error: e.message }));
    }
  };
  const resetPhotos = () => {
    setPhotos([]);
    setUnsure([]);
    setNotFound([]);
    setUnreadable(0);
    setText("");
  };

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
        if (reading) throw new Error("Wait for the photos to finish reading");
        if (!text.trim()) throw new Error(mode === "photo" ? "Add a photo of the cards first" : "Paste the decklist");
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
          {(["new", "url", "text", "photo"] as Mode[]).map((m) => (
            <button key={m} className={`tab ${mode === m ? "active" : ""}`} onClick={() => setMode(m)}>
              {MODE_LABEL[m]}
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

        {mode === "photo" && (
          <>
            <p className="muted small">
              Lay the cards out so every title is visible (around 20 per photo reads best) and take or upload pictures. Each photo
              adds to the list below, which you can correct before importing.
            </p>
            {!agentAvailable && (
              <div className="banner warn">
                Reading photos needs Claude API credentials, and the server has none. Set ANTHROPIC_API_KEY in the server's environment or its .env file, then restart it.
              </div>
            )}
            <div className="row gap wrap">
              <button className="btn primary" onClick={() => cameraInput.current?.click()}><Icon name="scan" size={15} /> Take photo</button>
              <button className="btn" onClick={() => fileInput.current?.click()}><Icon name="publish" size={15} /> Upload images</button>
              {photos.length > 0 && <button className="btn ghost" onClick={resetPhotos} disabled={reading || busy}>Start over</button>}
            </div>
            <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
            <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
            {photos.length > 0 && (
              <div className="scan-photos">
                {photos.map((p) => (
                  <div key={p.id} className={`scan-photo ${p.status}`} title={p.error}>
                    <img src={p.url} alt="" />
                    <span className="scan-photo-status">
                      {p.status === "reading" ? "Reading…" : p.status === "error" ? "Failed" : `${p.count} card${p.count === 1 ? "" : "s"}`}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {photos.filter((p) => p.status === "error").map((p) => (
              <div key={p.id} className="banner warn">A photo could not be read: {p.error}</div>
            ))}
            {unsure.length > 0 && <div className="banner warn">Hard to read, please check: {unsure.join(", ")}.</div>}
            {notFound.length > 0 && <div className="banner warn">Read but not recognised on Scryfall: {notFound.join(", ")}. Type the right name into the list.</div>}
            {unreadable > 0 && (
              <div className="banner warn">{unreadable} card{unreadable === 1 ? "" : "s"} could not be identified. Retake with the titles visible, or type them into the list.</div>
            )}
          </>
        )}

        {(mode === "text" || mode === "photo") && (
          <>
            <label>
              {mode === "photo" ? "Cards read (editable)" : "Decklist"}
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
          <button className="btn primary" onClick={submit} disabled={busy || (mode === "photo" && reading)}>
            {busy ? "Working…" : mode === "photo" && reading ? "Reading photos…" : mode === "new" ? "Create" : "Import"}
          </button>
        </div>
      </div>
    </div>
  );
}
