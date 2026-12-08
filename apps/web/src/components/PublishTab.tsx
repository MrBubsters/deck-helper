import { useEffect, useState } from "react";
import { api } from "../api";
import type { BoardDiff, Deck, PublishPlan } from "../types";
import { useToast } from "./Toast";

function DiffView({ diff }: { diff: BoardDiff }) {
  const boards = Object.keys(diff);
  if (boards.length === 0) return <div className="ok">Host matches the local deck.</div>;
  return (
    <div className="diff">
      {boards.map((b) => (
        <div key={b}>
          <h4>{b}</h4>
          {Object.entries(diff[b].add).map(([n, q]) => <div key={"a" + n} className="add">+{q} {n}</div>)}
          {Object.entries(diff[b].remove).map(([n, q]) => <div key={"r" + n} className="rem">−{q} {n}</div>)}
        </div>
      ))}
    </div>
  );
}

export default function PublishTab({ deck, onChanged }: { deck: Deck; onChanged: () => void }) {
  const [plan, setPlan] = useState<PublishPlan | null>(null);
  const [link, setLink] = useState("");
  const [withTags, setWithTags] = useState(false);
  const [tagged, setTagged] = useState<string | null>(null);
  useEffect(() => {
    if (withTags) api.deckText(deck.slug, true, true).then(setTagged).catch((e) => toast.error(e.message));
    else setTagged(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withTags, deck]);
  const toast = useToast();

  const load = () => api.publish(deck.slug).then(setPlan).catch((e) => toast.error(e.message));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deck]);

  const copy = async () => {
    if (!plan) return;
    await navigator.clipboard.writeText(tagged ?? plan.bulk_edit_text);
    toast.info("Decklist copied. Paste it into Moxfield → Bulk Edit (or any host's text import).");
  };

  const synced = async () => {
    await api.markSynced(deck.slug);
    toast.info("Marked as synced");
    onChanged();
    load();
  };

  const addLink = async () => {
    if (!link.trim()) return;
    try {
      await api.link(deck.slug, link.trim());
      setLink("");
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  if (!plan) return <div className="tab-status pad muted">Loading…</div>;
  const hasRemote = !("error" in plan.diff);

  return (
    <div className="publish">
      <div className="panel">
        <h3>Where this deck lives online</h3>
        {Object.keys(deck.sources).length === 0 && <p className="muted">Not linked to a host yet.</p>}
        {Object.entries(deck.sources).map(([k, v]) => (
          <div key={k} className="row gap"><span className="tag">{k}</span><a href={v} target="_blank" rel="noreferrer">{v}</a></div>
        ))}
        <div className="row gap">
          <input className="grow" value={link} onChange={(e) => setLink(e.target.value)} placeholder="Link a Moxfield or Archidekt URL" />
          <button className="btn" onClick={addLink}>Link</button>
        </div>
        <p className="muted small">
          No deck host offers a supported write API, so publishing is copy‑and‑paste: copy the list below, open the deck on the host,
          use <b>Bulk Edit</b> (Moxfield) or <b>Import</b> (Archidekt), paste, save. Then mark it synced here.
        </p>
      </div>

      <div className="panel">
        <h3>Changes since last sync</h3>
        {hasRemote ? <DiffView diff={plan.diff as BoardDiff} /> : <div className="muted">No sync snapshot yet. After you publish once, press “Mark as synced”.</div>}
        <div className="row gap">
          <button className="btn primary" onClick={copy}>Copy decklist</button>
          {plan.moxfield_url && <a className="btn" href={plan.moxfield_url} target="_blank" rel="noreferrer">Open on Moxfield ↗</a>}
          <button className="btn" onClick={synced}>Mark as synced</button>
        </div>
      </div>

      <div className="panel">
        <h3>Decklist text</h3>
        <label className="row small">
          <input type="checkbox" checked={withTags} onChange={(e) => setWithTags(e.target.checked)} />
          Include blocks as Moxfield tags (<code>#Tag</code>)
        </label>
        <textarea readOnly rows={18} value={tagged ?? plan.bulk_edit_text} onFocus={(e) => e.target.select()} />
      </div>
    </div>
  );
}
