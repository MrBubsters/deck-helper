import { useEffect, useState } from "react";
import { api } from "../api";
import type { Card, Deck, Printing } from "../types";
import { money } from "../util";
import { useToast } from "./Toast";

/** The printing a deck uses for one card (default: the cheapest), with a list of the card's printings to switch to. */
export default function PrintingPicker({ deck, name, card, onChanged }: { deck: Deck; name: string; card?: Card; onChanged: () => Promise<void> }) {
  const [isOpen, setIsOpen] = useState(false);
  const [printings, setPrintings] = useState<Printing[] | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const toast = useToast();
  const chosen = deck.printings?.[name];

  useEffect(() => {
    setIsOpen(false);
    setPrintings(null);
  }, [name]);

  useEffect(() => {
    if (!isOpen || printings) return;
    let isCurrent = true;
    api.printings(name)
      .then((r) => isCurrent && setPrintings(r.printings))
      .catch((e) => {
        if (!isCurrent) return;
        toast.error(e.message);
        setIsOpen(false);
      });
    return () => {
      isCurrent = false;
    };
  }, [isOpen, printings, name, toast]);

  const choose = async (printing: string | null) => {
    setIsSaving(true);
    try {
      await api.setPrinting(deck.slug, name, printing);
      await onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setIsSaving(false);
    }
  };

  const cheapest = printings?.[0];
  return (
    <div className="printing">
      <div className="row gap printing-current">
        <span className="muted">
          Printing <b>{card?.set ? `${card.set.toUpperCase()} #${card.collector_number ?? "?"}` : "—"}</b>
        </span>
        <span className="tag">{chosen ? "chosen" : "cheapest"}</span>
        <button className="btn small" onClick={() => setIsOpen((open) => !open)} aria-expanded={isOpen}>
          {isOpen ? "Done" : "Change"}
        </button>
      </div>
      {isOpen && !printings && <div className="muted small">Loading printings…</div>}
      {isOpen && printings && (
        <>
          {chosen && (
            <button className="btn small" disabled={isSaving} onClick={() => choose(null)}>
              Use the cheapest{cheapest?.usd != null ? ` (${money(cheapest.usd)})` : ""}
            </button>
          )}
          <ul className="printing-list">
            {printings.map((p, i) => {
              const isCurrent = card?.scryfall_id === p.scryfall_id;
              return (
                <li key={p.scryfall_id}>
                  <button
                    className={`printing-option${isCurrent ? " current" : ""}`}
                    disabled={isSaving || isCurrent}
                    // The first row is the default: picking it clears the choice, so the deck keeps following the cheapest printing.
                    onClick={() => choose(i === 0 ? null : p.scryfall_id)}
                    title={`${p.set_name} #${p.collector_number}`}
                  >
                    {p.image ? <img src={p.image} alt="" loading="lazy" /> : <span className="printing-noimg" />}
                    <span className="printing-set">
                      <b>{p.set_name || p.set.toUpperCase()}</b>
                      <span className="muted small">
                        {p.set.toUpperCase()} #{p.collector_number}
                        {p.released_at ? ` · ${p.released_at.slice(0, 4)}` : ""}
                        {!p.finishes.includes("nonfoil") && p.finishes.length ? ` · ${p.finishes.join("/")} only` : ""}
                      </span>
                    </span>
                    <span className="printing-price">{p.usd != null ? money(p.usd) : "—"}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {printings.length === 0 && <div className="muted small">No paper printings found.</div>}
        </>
      )}
    </div>
  );
}
