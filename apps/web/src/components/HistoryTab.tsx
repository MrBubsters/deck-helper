import { useEffect, useState } from "react";
import { api } from "../api";
import type { HistoryEntry } from "../types";
import { ago } from "../util";
import { useToast } from "./Toast";

export default function HistoryTab({ slug }: { slug: string }) {
  const [items, setItems] = useState<HistoryEntry[] | null>(null);
  const toast = useToast();
  useEffect(() => {
    api.history(slug).then(setItems).catch((e) => toast.error(e.message));
  }, [slug, toast]);
  if (!items) return <div className="tab-status pad muted">Loading…</div>;
  return (
    <div className="history">
      {[...items].reverse().map((h, i) => (
        <div key={i} className={`hist ${h.action}`}>
          <div className="hist-head">
            <span className={`tag ${h.action}`}>{h.action}</span>
            <span className="muted small">{h.board}</span>
            <span className="muted small" title={h.at}>{ago(h.at)}</span>
          </div>
          {h.cards.length > 0 && <div className="hist-cards">{h.cards.join(", ")}</div>}
          {h.reason && <div className="hist-reason">{h.reason}</div>}
        </div>
      ))}
      {items.length === 0 && <div className="pad muted">No history yet.</div>}
    </div>
  );
}
