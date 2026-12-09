import { useEffect, useState } from "react";
import { api } from "../api";
import { ROLES } from "@deck-helper/core/shared";
import type { Candidate, Card, Deck, RecommendResult, ThemeLink } from "../types";
import { money } from "../util";
import { ManaCost } from "../brand";
import type { DeckOps } from "./DeckView";
import CardTile from "./CardTile";
import CardDetail from "./CardDetail";
import { useToast } from "./Toast";
import { ScaleControl, useStoredChoice, useViewScale } from "./viewScale";

export default function RecommendTab({ deck, ops }: { deck: Deck; ops: DeckOps }) {
  const [role, setRole] = useState("");
  const [theme, setTheme] = useState("");
  const [query, setQuery] = useState("");
  const [maxUsd, setMaxUsd] = useState("");
  const [newOnly, setNewOnly] = useState(false);
  const [noLands, setNoLands] = useState(true);
  const [noGC, setNoGC] = useState(false);
  const [res, setRes] = useState<RecommendResult | null>(null);
  const [themes, setThemes] = useState<ThemeLink[]>([]);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState<Candidate | null>(null);
  const [view, setView] = useStoredChoice<"grid" | "list">("dh.recView", "grid", ["grid", "list"]);
  const { scale, effScale, setScale } = useViewScale("dh.recScale.v2", view);
  const toast = useToast();

  const run = async () => {
    setBusy(true);
    try {
      const r = await api.recommend({
        deck: deck.slug,
        roles: role ? [role] : undefined,
        themes: theme ? [theme] : undefined,
        queries: query.trim() ? [query.trim()] : undefined,
        max_usd: maxUsd ? Number(maxUsd) : undefined,
        new_only: newOnly,
        include_lands: !noLands,
        no_game_changers: noGC,
        limit: 48,
      });
      setRes(r);
      if (r.edhrec_themes) setThemes(r.edhrec_themes);
      r.warnings.forEach((w) => toast.info(w));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const isCmd = deck.format_rules.commander;
  useEffect(() => {
    if (isCmd && deck.commanders.length) run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deck.slug]);

  if (isCmd && !deck.commanders.length) return <div className="tab-status pad muted">Set a commander first; recommendations come from its EDHREC page.</div>;

  return (
    <div className={`rec ${sel ? "with-detail" : ""}`}>
      <div className="rec-main" style={{ "--scale": effScale } as React.CSSProperties}>
        <div className="filters">
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">any role</option>
            {ROLES.map((r) => <option key={r} value={r}>{r.replace("_", " ")}</option>)}
          </select>
          {isCmd && (
            <select value={theme} onChange={(e) => setTheme(e.target.value)}>
              <option value="">any theme</option>
              {themes.map((t) => <option key={t.slug} value={t.slug}>{t.theme} ({t.count})</option>)}
            </select>
          )}
          <input className="grow" value={query} onChange={(e) => setQuery(e.target.value)} placeholder='Scryfall query, e.g. o:"whenever a creature you control dies"' onKeyDown={(e) => e.key === "Enter" && run()} />
          <input className="short" value={maxUsd} onChange={(e) => setMaxUsd(e.target.value)} placeholder="max $" inputMode="decimal" />
          <label className="row"><input type="checkbox" checked={newOnly} onChange={(e) => setNewOnly(e.target.checked)} /> new/hot</label>
          <label className="row"><input type="checkbox" checked={noLands} onChange={(e) => setNoLands(e.target.checked)} /> no lands</label>
          <label className="row"><input type="checkbox" checked={noGC} onChange={(e) => setNoGC(e.target.checked)} /> no GC</label>
          <button className="btn primary" onClick={run} disabled={busy}>{busy ? "…" : "Find"}</button>
          <div className="seg">
            <button className={view === "grid" ? "active" : ""} onClick={() => setView("grid")}>Art</button>
            <button className={view === "list" ? "active" : ""} onClick={() => setView("list")}>List</button>
          </div>
          <ScaleControl view={view} scale={scale} onChange={setScale} />
        </div>
        {!isCmd && !res && (
          <div className="pad muted">
            EDHREC data is Commander-only, so {deck.format_rules.label} suggestions come from Scryfall. Enter a query (e.g. <code>o:"draw a card" mv&lt;=2</code>) and press Find;
            results are limited to {deck.format_rules.label}-legal cards.
          </div>
        )}
        {res && (
          <div className="muted small pad-h">
            {res.edhrec_header} · {res.edhrec_decks?.toLocaleString()} decks on EDHREC · pool {res.pool_size} · score = synergy + 0.6×inclusion + theme/new bonuses
          </div>
        )}
        {view === "list" ? (
          <div className="rec-list-wrap">
            <table className="list rec-list">
              <thead>
                <tr><th>Card</th><th></th><th>Type</th><th className="right">Syn</th><th className="right">Decks</th><th className="right">Price</th><th className="right">Score</th><th></th></tr>
              </thead>
              <tbody>
                {res?.candidates.map((c) => (
                  <tr key={c.name} className={`${sel?.name === c.name ? "active" : ""} ${c.in_maybeboard ? "dim" : ""}`} onClick={() => setSel(c)}>
                    <td className="name">{c.name}</td>
                    <td className="cost"><ManaCost cost={(c as unknown as Card).mana_cost} size={13 * effScale} /></td>
                    <td className="muted">{(c as unknown as Card).type_line}</td>
                    <td className="right">{c.synergy != null ? `${(c.synergy * 100).toFixed(0)}%` : ""}</td>
                    <td className="right">{c.inclusion != null ? `${(c.inclusion * 100).toFixed(0)}%` : ""}</td>
                    <td className="muted right">{c.usd != null ? money(c.usd) : ""}</td>
                    <td className="right">{c.score.toFixed(2)}</td>
                    <td className="row-actions" onClick={(e) => e.stopPropagation()}>
                      <button onClick={() => ops.add([c.name], "maybeboard", `recommended: ${c.why.join("; ")}`)} disabled={c.in_maybeboard}>{c.in_maybeboard ? "in maybe" : "+ maybe"}</button>
                      <button onClick={() => ops.add([c.name], "mainboard", `recommended: ${c.why.join("; ")}`)}>+ main</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
        <div className="grid rec-grid">
          {res?.candidates.map((c) => (
            <div key={c.name} className="rec-card">
              <CardTile
                name={c.name}
                card={c as unknown as Card}
                badge={c.score.toFixed(2)}
                dim={c.in_maybeboard}
                onClick={() => setSel(c)}
                actions={
                  <>
                    <button onClick={() => ops.add([c.name], "maybeboard", `recommended: ${c.why.join("; ")}`)} disabled={c.in_maybeboard}>{c.in_maybeboard ? "in maybe" : "+ maybe"}</button>
                    <button onClick={() => ops.add([c.name], "mainboard", `recommended: ${c.why.join("; ")}`)}>+ main</button>
                  </>
                }
              />
              <div className="rec-why small">
                <div className="row gap wrap">
                  {c.synergy != null && <span className={`tag ${c.synergy > 0.15 ? "good" : ""}`}>syn {(c.synergy * 100).toFixed(0)}%</span>}
                  {c.inclusion != null && <span className="tag">{(c.inclusion * 100).toFixed(0)}% of decks</span>}
                  {c.usd != null && <span className="tag">{money(c.usd)}</span>}
                </div>
              </div>
            </div>
          ))}
        </div>
        )}
        {res && res.candidates.length === 0 && <div className="pad muted">Nothing matched. Loosen the filters.</div>}
      </div>
      {sel && (
        <CardDetail
          name={sel.name}
          card={sel as unknown as Card}
          onClose={() => setSel(null)}
          extra={
            <div className="why-list">
              <h4>Why it scores {sel.score.toFixed(2)}</h4>
              <ul>{sel.why.map((w, i) => <li key={i}>{w}</li>)}</ul>
              {sel.roles.length > 0 && <div className="muted small">roles: {sel.roles.join(", ")}</div>}
            </div>
          }
          actions={
            <>
              <button className="btn primary" onClick={() => ops.add([sel.name], "maybeboard", `recommended: ${sel.why.join("; ")}`)}>Add to maybeboard</button>
              <button className="btn" onClick={() => ops.add([sel.name], "mainboard", `recommended: ${sel.why.join("; ")}`)}>Add to mainboard</button>
            </>
          }
        />
      )}
    </div>
  );
}
