import { useEffect, useMemo, useRef, useState } from "react";
import { api, type CompareResult, type ScanResult } from "../api";
import { Icon } from "../brand";
import type { Board, Card, Deck } from "../types";
import type { DeckOps } from "./DeckView";
import CardNameInput from "./CardNameInput";
import CardTile from "./CardTile";
import { useToast } from "./Toast";
import { photoDataUrl as toDataUrl } from "../util";

const SYNC_REASON = "synced with physical deck (photo scan)";

type Mode = "add" | "check";

interface Photo {
  id: number;
  url: string;
  status: "reading" | "done" | "error";
  error?: string;
  result?: ScanResult;
}

interface Seen {
  name: string;
  qty: number;
  certain: boolean;
  card?: Card;
}

const key = (n: string) => n.split(" // ")[0].trim().toLowerCase();

export default function ScanTab({ deck, ops, agentAvailable }: { deck: Deck; ops: DeckOps; agentAvailable: boolean }) {
  const toast = useToast();
  const [mode, setMode] = useState<Mode>("add");
  const [photos, setPhotos] = useState<Photo[]>([]);
  /** Quantities the user corrected by hand (0 = dropped), by card name. */
  const [edits, setEdits] = useState<Record<string, number>>({});
  /** Cards typed in by hand (for ones the photo missed or misread). */
  const [manual, setManual] = useState<Record<string, Card>>({});
  const [manualName, setManualName] = useState("");
  const [board, setBoard] = useState<Board>("mainboard");
  const [skipOwned, setSkipOwned] = useState(true);
  const [busy, setBusy] = useState(false);
  const [compare, setCompare] = useState<CompareResult | null>(null);
  const nextId = useRef(1);
  const cameraInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Object URLs for the thumbnails are released when the tab goes away.
  const urls = useRef<string[]>([]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const reading = photos.some((p) => p.status === "reading");

  const addFiles = (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      const id = nextId.current++;
      const url = URL.createObjectURL(file);
      urls.current.push(url);
      setPhotos((ps) => [...ps, { id, url, status: "reading" }]);
      const settle = (patch: Partial<Photo>) => setPhotos((ps) => ps.map((p) => (p.id === id ? { ...p, ...patch } : p)));
      toDataUrl(file)
        .catch(() => { throw new Error("This image could not be opened. Use a JPEG or PNG photo."); })
        .then((image) => api.scan(image))
        .then((result) => settle({ status: "done", result }))
        .catch((e: Error) => settle({ status: "error", error: e.message }));
    }
  };

  /** Everything seen so far: all photos added up, plus hand-typed cards, with the user's corrections applied. */
  const seen = useMemo<Seen[]>(() => {
    const m = new Map<string, Seen>();
    for (const p of photos)
      for (const c of p.result?.cards ?? []) {
        const e = m.get(c.name);
        if (e) { e.qty += c.qty; e.certain &&= c.certain; }
        else m.set(c.name, { name: c.name, qty: c.qty, certain: c.certain, card: c.card });
      }
    for (const [name, card] of Object.entries(manual)) if (!m.has(name)) m.set(name, { name, qty: 1, certain: true, card });
    for (const [name, qty] of Object.entries(edits)) {
      const e = m.get(name);
      if (e) e.qty = qty;
    }
    return [...m.values()].filter((e) => e.qty > 0).sort((a, b) => Number(a.certain) - Number(b.certain) || a.name.localeCompare(b.name));
  }, [photos, manual, edits]);

  const notFound = useMemo(() => photos.flatMap((p) => p.result?.not_found ?? []), [photos]);
  const unreadable = photos.reduce((n, p) => n + (p.result?.unreadable ?? 0), 0);
  const total = seen.reduce((n, e) => n + e.qty, 0);

  const owned = useMemo(() => new Set([...deck.commanders, ...Object.keys(deck.boards.mainboard)].map(key)), [deck]);
  const toAdd = mode === "add" && skipOwned ? seen.filter((e) => !owned.has(key(e.name))) : seen;
  const toAddCount = toAdd.reduce((n, e) => n + e.qty, 0);

  const setQty = (name: string, qty: number) => setEdits((x) => ({ ...x, [name]: Math.max(0, qty) }));

  const addManual = async (raw: string) => {
    const name = raw.trim();
    if (!name) return;
    try {
      const r = await api.cards([name]);
      const card = r.cards[0];
      if (!card) return toast.error(`Not found on Scryfall: ${name}`);
      const have = seen.find((e) => e.name === card.name);
      if (have) setQty(card.name, have.qty + 1);
      else {
        setManual((m) => ({ ...m, [card.name]: card }));
        setEdits((x) => ({ ...x, [card.name]: 1 }));
      }
      setManualName("");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const reset = () => {
    setPhotos([]);
    setEdits({});
    setManual({});
    setCompare(null);
  };

  const addToDeck = async () => {
    if (!toAdd.length) return;
    setBusy(true);
    try {
      await ops.add(toAdd.flatMap((e) => Array<string>(e.qty).fill(e.name)), board, "added from a photo scan");
      toast.info(`Added ${toAddCount} card${toAddCount === 1 ? "" : "s"} to the ${board}.`);
      reset();
    } finally {
      setBusy(false);
    }
  };

  // Check mode: compare what was seen with the list whenever either changes (and no photo is still being read).
  const counts = useMemo(() => Object.fromEntries(seen.map((e) => [e.name, e.qty])), [seen]);
  useEffect(() => {
    if (mode !== "check" || reading || !seen.length) {
      setCompare(null);
      return;
    }
    let live = true;
    api.comparePhysical(deck.slug, counts).then((r) => live && setCompare(r)).catch((e: Error) => live && toast.error(e.message));
    return () => { live = false; };
  }, [mode, reading, counts, seen.length, deck, toast]);

  /** Apply list changes, then reload the deck (which re-runs the comparison). */
  const sync = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
      await ops.refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const isCommander = (name: string) => deck.commanders.some((c) => key(c) === key(name));
  /** Make the list hold as many copies as the physical deck does. */
  const dropMissing = (rows: CompareResult["missing"]) =>
    sync(async () => {
      for (const r of rows) if (!isCommander(r.name)) await api.setQty(deck.slug, r.name, r.physical, "mainboard", SYNC_REASON);
    });
  const addExtra = (rows: CompareResult["extra"]) =>
    sync(async () => {
      for (const r of rows) {
        if (r.board) await api.moveCards(deck.slug, [r.name], r.board, "mainboard", SYNC_REASON);
        else await api.addCards(deck.slug, Array<string>(r.physical - r.expected).fill(r.name), "mainboard", SYNC_REASON);
      }
    });

  const removable = compare?.missing.filter((r) => !isCommander(r.name)) ?? [];

  return (
    <div className="scan">
      <div className="toolbar">
        <div className="seg">
          <button className={mode === "add" ? "active" : ""} onClick={() => setMode("add")}>Add cards from photos</button>
          <button className={mode === "check" ? "active" : ""} onClick={() => setMode("check")}>Check physical deck</button>
        </div>
        <div className="row gap wrap">
          <button className="btn primary" onClick={() => cameraInput.current?.click()}><Icon name="scan" size={15} /> Take photo</button>
          <button className="btn" onClick={() => fileInput.current?.click()}><Icon name="publish" size={15} /> Upload images</button>
          {photos.length > 0 && <button className="btn ghost" onClick={reset} disabled={reading || busy}>Start over</button>}
        </div>
        <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
        <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
      </div>

      <p className="scan-help muted">
        {mode === "add"
          ? "Lay cards out so every title is visible and take a photo, or upload pictures. Review what was read, then add it to the deck."
          : "Photograph the whole physical deck, a batch of cards per photo (around 20 reads best). Each photo adds to the count, which is then compared with this list's commander and mainboard."}
      </p>

      {!agentAvailable && (
        <div className="banner warn">
          Reading photos needs Claude API credentials, and the server has none. Set ANTHROPIC_API_KEY in the server's environment or its .env file, then restart it.
        </div>
      )}

      {photos.length > 0 && (
        <div className="scan-photos">
          {photos.map((p) => (
            <div key={p.id} className={`scan-photo ${p.status}`} title={p.error}>
              <img src={p.url} alt="" />
              <span className="scan-photo-status">
                {p.status === "reading" ? "Reading…" : p.status === "error" ? "Failed" : `${p.result!.cards.reduce((n, c) => n + c.qty, 0)} cards`}
              </span>
              <button title="Remove this photo and its cards" aria-label="Remove photo" onClick={() => setPhotos((ps) => ps.filter((x) => x.id !== p.id))}>×</button>
            </div>
          ))}
        </div>
      )}

      {photos.filter((p) => p.status === "error").map((p) => (
        <div key={p.id} className="banner warn">A photo could not be read: {p.error}</div>
      ))}
      {notFound.length > 0 && (
        <div className="banner warn">
          Read but not recognised on Scryfall: {notFound.map((n) => (n.qty > 1 ? `${n.read_as} ×${n.qty}` : n.read_as)).join(", ")}. Type the right name below to include it.
        </div>
      )}
      {unreadable > 0 && (
        <div className="banner warn">{unreadable} card{unreadable === 1 ? "" : "s"} in the photos could not be identified. Retake with the titles visible, or type them in below.</div>
      )}

      {(photos.length > 0 || seen.length > 0) && (
        <section className="group">
          <h4>
            {mode === "add" ? "Cards read" : "Physical deck so far"} <span className="muted">{total}</span>
          </h4>
          <div className="scan-manual">
            <CardNameInput value={manualName} onChange={setManualName} onSubmit={addManual} placeholder="Add a card the photo missed… (Enter)" />
            <button className="btn" onClick={() => addManual(manualName)}>Add</button>
          </div>
          {seen.length === 0 && !reading && <p className="muted">No cards read yet.</p>}
          <div className="grid">
            {seen.map((e) => (
              <CardTile
                key={e.name}
                name={e.name}
                card={e.card}
                qty={e.qty}
                badge={!e.certain ? "CHECK" : mode === "add" && owned.has(key(e.name)) ? "IN DECK" : undefined}
                dim={mode === "add" && skipOwned && owned.has(key(e.name))}
                actions={
                  <>
                    <button title="One fewer" onClick={() => setQty(e.name, e.qty - 1)}>−</button>
                    <span>{e.qty}</span>
                    <button title="One more" onClick={() => setQty(e.name, e.qty + 1)}>+</button>
                    <button title="Not this card: drop it" onClick={() => setQty(e.name, 0)}>Drop</button>
                  </>
                }
              />
            ))}
          </div>
          {seen.some((e) => !e.certain) && <p className="muted small">CHECK marks a card whose title was hard to read. Confirm it, or drop it and type the right one.</p>}
        </section>
      )}

      {mode === "add" && seen.length > 0 && (
        <div className="scan-commit">
          <label className="row">
            <input type="checkbox" checked={skipOwned} onChange={(e) => setSkipOwned(e.target.checked)} /> Skip cards already in the deck
          </label>
          <select value={board} onChange={(e) => setBoard(e.target.value as Board)}>
            <option value="mainboard">to mainboard</option>
            <option value="maybeboard">to maybeboard</option>
            <option value="sideboard">to sideboard</option>
          </select>
          <button className="btn primary lg" disabled={reading || busy || !toAddCount} onClick={addToDeck}>
            {reading ? "Reading photos…" : `Add ${toAddCount} card${toAddCount === 1 ? "" : "s"}`}
          </button>
        </div>
      )}

      {mode === "check" && compare && (
        <section className="group scan-compare">
          <h4>Compared with the list</h4>
          <div className={`banner ${compare.in_sync ? "ok" : "warn"}`}>
            {compare.in_sync
              ? `The physical deck matches the list: all ${compare.expected_count} cards accounted for.`
              : `${compare.matched} of ${compare.expected_count} listed cards found in ${compare.physical_count} photographed. ${compare.missing.length} missing from the photos, ${compare.extra.length} not on the list.`}
          </div>

          {compare.missing.length > 0 && (
            <div className="panel">
              <h3>
                On the list, not in the photos <span className="muted">{compare.missing.reduce((n, r) => n + r.expected - r.physical, 0)}</span>
                <span className="spacer" />
                {removable.length > 0 && <button className="btn small danger" disabled={busy} onClick={() => dropMissing(removable)}>Remove all from list</button>}
              </h3>
              <p className="muted small">Either these are not in the physical deck, or a photo missed them. Take another photo to recount, or remove them from the list.</p>
              <table className="list">
                <tbody>
                  {compare.missing.map((r) => (
                    <tr key={r.name}>
                      <td className="name">{r.name}</td>
                      <td className="muted">{isCommander(r.name) ? "commander" : `list ${r.expected}, seen ${r.physical}`}</td>
                      <td className="row-actions">
                        {!isCommander(r.name) && <button disabled={busy} onClick={() => dropMissing([r])}>{r.physical ? `Set list to ${r.physical}` : "Remove from list"}</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {compare.extra.length > 0 && (
            <div className="panel">
              <h3>
                In the photos, not on the list <span className="muted">{compare.extra.reduce((n, r) => n + r.physical - r.expected, 0)}</span>
                <span className="spacer" />
                <button className="btn small" disabled={busy} onClick={() => addExtra(compare.extra)}>Add all to list</button>
              </h3>
              <table className="list">
                <tbody>
                  {compare.extra.map((r) => (
                    <tr key={r.name}>
                      <td className="name">{r.name}</td>
                      <td className="muted">{r.board ? `in the ${r.board}` : r.expected ? `list ${r.expected}, seen ${r.physical}` : "not in this deck"}</td>
                      <td className="row-actions">
                        <button disabled={busy} onClick={() => addExtra([r])}>{r.board ? "Move to mainboard" : r.expected ? `Set list to ${r.physical}` : "Add to list"}</button>
                        <button disabled={busy} title="Misread: drop it from the count" onClick={() => setQty(r.name, r.expected)}>Not this card</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
