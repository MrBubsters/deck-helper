import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { accountKey } from "../storageKeys";
import type { Combo, CombosResult, Deck } from "../types";
import type { DeckOps } from "./DeckView";
import { Icon, ManaCost, OracleText } from "../brand";
import { useToast } from "./Toast";
import CardDetail from "./CardDetail";

/**
 * Pieces you have access to right now (hand / battlefield), remembered per deck for the current game, and per
 * account: on a shared browser another account's deck with the same slug has its own pieces.
 */
function useGamePieces(slug: string): [Set<string>, (name: string) => void, () => void] {
  const [account, setAccount] = useState<string | null | undefined>(undefined); // undefined until the session is known
  useEffect(() => { api.session().then((s) => setAccount(s.account), () => setAccount(undefined)); }, []);
  const key = account === undefined ? null : accountKey(`dh.game.${slug}`, account);
  const [have, setHave] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!key) return;
    try { setHave(new Set(JSON.parse(localStorage.getItem(key) || "[]"))); } catch { setHave(new Set()); }
  }, [key]);
  const save = (s: Set<string>) => { if (key) try { localStorage.setItem(key, JSON.stringify([...s])); } catch { /* private mode */ } };
  const toggle = (name: string) => setHave((prev) => {
    const next = new Set(prev);
    if (next.has(name)) next.delete(name); else next.add(name);
    save(next);
    return next;
  });
  const reset = () => { setHave(new Set()); save(new Set()); };
  return [have, toggle, reset];
}

function Badges({ c }: { c: Combo }) {
  const f = c.flags || {};
  return (
    <span className="combo-badges">
      {f.two_card && <span className="tag bad" title="Only two cards: easy to assemble, a big jump in power">2-card</span>}
      {!f.two_card && f.arguably_two_card && <span className="tag warn" title="Arguably two cards (e.g. one piece is a commander or easy to find)">≈2-card</span>}
      {c.wins && <span className="tag bad">Wins the game</span>}
      {f.lock && <span className="tag warn">Lock</span>}
      {f.extra_turns && <span className="tag warn">Extra turns</span>}
      {f.mass_land_denial && <span className="tag warn">Mass land denial</span>}
      {f.controls_opponents && <span className="tag warn">Controls opponents</span>}
      {c.infinite && !c.wins && <span className="tag gc">Infinite</span>}
    </span>
  );
}

function ComboCardView({ c, mode, have, onToggle, onAddMissing, onOpen }: {
  c: Combo;
  mode: "build" | "game";
  have?: Set<string>;
  onToggle?: (name: string) => void;
  onAddMissing?: (name: string) => void;
  onOpen: (name: string) => void;
}) {
  const got = have ? c.cards.filter((x) => have.has(x.name)).length : 0;
  const ready = mode === "game" && got === c.cards.length;
  return (
    <article className={`combo ${ready ? "ready" : ""} ${c.missing.length ? "near" : ""}`}>
      <div className="combo-pieces">
        {c.cards.map((x, i) => {
          const on = have?.has(x.name);
          return (
            <span key={x.name} className="combo-piece-wrap">
              {i > 0 && <span className="combo-plus">+</span>}
              <button
                type="button"
                className={`combo-piece ${x.in_deck ? "" : "missing"} ${mode === "game" ? "tappable" : ""} ${on ? "have" : ""}`}
                title={`${x.name}${x.zones.length ? ` (${x.zones.join(" / ")})` : ""}${x.must_be_commander ? " — must be your commander" : ""}`}
                onClick={() => (mode === "game" ? onToggle?.(x.name) : onOpen(x.name))}
              >
                {x.image ? <img src={x.image} alt={x.name} loading="lazy" /> : <span className="combo-piece-name">{x.name}</span>}
                {!x.in_deck && <span className="combo-piece-flag">missing</span>}
                {mode === "game" && on && <span className="combo-piece-check">✓</span>}
              </button>
              {mode === "game" && (
                <button type="button" className="btn small combo-piece-info" onClick={() => onOpen(x.name)} aria-label={`Details for ${x.name}`} title="Card details">ⓘ</button>
              )}
            </span>
          );
        })}
      </div>

      <div className="combo-body">
        <div className="combo-head">
          {mode === "game" && <span className={`combo-progress ${ready ? "ok" : ""}`}>{ready ? "Ready" : `${got}/${c.cards.length} pieces`}</span>}
          <Badges c={c} />
          {c.mana_needed && <span className="combo-mana"><span className="muted small">needs</span> <ManaCost cost={c.mana_needed} size={14} /> <span className="muted small">to start</span></span>}
        </div>
        <ul className="combo-produces">
          {c.produces.slice(0, 6).map((p) => <li key={p}>{p}</li>)}
          {c.produces.length > 6 && <li className="muted">+{c.produces.length - 6} more</li>}
        </ul>
        {c.missing.length > 0 && onAddMissing && (
          <div className="row gap wrap combo-missing">
            <span className="muted small">Needs</span>
            {c.missing.map((m) => (
              <button key={m} className="btn small" onClick={() => onAddMissing(m)} title="Add to the maybeboard">
                <Icon name="plus" size={13} /> {m}
              </button>
            ))}
          </div>
        )}
        <details className="combo-how" open={ready}>
          <summary>How it works</summary>
          {(c.prerequisites.length > 0 || c.requires.length > 0) && (
            <div className="combo-prereq">
              {c.cards.filter((x) => x.zones.length).map((x) => (
                <div key={x.name}><b>{x.name}</b> on the {x.zones.join(" or ")}{x.state ? ` (${x.state})` : ""}{x.must_be_commander ? ", as your commander" : ""}</div>
              ))}
              {c.requires.map((r) => <div key={r}>{r}</div>)}
              {c.prerequisites.map((p) => <div key={p}><OracleText text={p} size={13} /></div>)}
            </div>
          )}
          <ol className="combo-steps">
            {c.steps.map((s, i) => <li key={i}><OracleText text={s} size={13} /></li>)}
          </ol>
          <a href={c.url} target="_blank" rel="noreferrer" className="small">Open on Commander Spellbook ↗</a>
        </details>
      </div>
    </article>
  );
}

export default function CombosTab({ deck, ops }: { deck: Deck; ops: DeckOps }) {
  const [data, setData] = useState<CombosResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"build" | "game">("build");
  const [have, toggle, reset] = useGamePieces(deck.slug);
  const [selected, setSelected] = useState<string | null>(null);
  const toast = useToast();
  const open = (name: string) => setSelected((cur) => (cur === name ? null : name));

  useEffect(() => {
    setError(null);
    api.combos(deck.slug).then(setData).catch((e) => setError(e.message));
  }, [deck]);

  const included = useMemo(() => {
    if (!data) return [];
    if (mode !== "game") return data.included;
    const score = (c: Combo) => c.cards.filter((x) => have.has(x.name)).length / c.cards.length;
    return [...data.included].sort((a, b) => score(b) - score(a));
  }, [data, mode, have]);

  const addMissing = (name: string) => ops.add([name], "maybeboard", "completes a combo (Commander Spellbook)").then(() => toast.info(`${name} added to the maybeboard`));

  if (error) return <div className="tab-status pad"><div className="banner warn">Couldn't reach Commander Spellbook: {error}</div></div>;
  if (!data) return <div className="tab-status pad muted">Checking combos with Commander Spellbook…</div>;

  const est = data.bracket_estimate;
  const ready = mode === "game" ? data.included.filter((c) => c.cards.every((x) => have.has(x.name))).length : 0;

  const card = selected ? deck.cards?.[selected] : undefined;

  return (
    <div className={`combos-tab${selected ? " with-detail" : ""}`}>
    <div className="combos">
      <div className="combos-bar">
        <div className="combos-summary">
          <div className="combos-stat">
            <b>{data.included.length}</b>
            <small>combo{data.included.length === 1 ? "" : "s"} in deck</small>
          </div>
          <div className="combos-stat">
            <b>{data.almost_total}</b>
            <small>one card away</small>
          </div>
          {est?.label && (
            <div className="combos-stat" title="Commander Spellbook's estimate from combos, Game Changers, extra turns and mass land denial">
              <b>{est.label}</b>
              <small>Spellbook bracket estimate</small>
            </div>
          )}
          {mode === "game" && (
            <div className="combos-stat">
              <b className={ready ? "ok" : ""}>{ready}</b>
              <small>ready right now</small>
            </div>
          )}
        </div>
        <div className="row gap wrap">
          <div className="seg" title="Game mode: tap the pieces you have in hand or on the battlefield">
            <button className={mode === "build" ? "active" : ""} onClick={() => setMode("build")}>Deckbuilding</button>
            <button className={mode === "game" ? "active" : ""} onClick={() => setMode("game")}>Game mode</button>
          </div>
          {mode === "game" && <button className="btn small" onClick={reset}>New game</button>}
        </div>
      </div>

      {mode === "game" && (
        <p className="pad-h muted small">Tap the pieces you can use right now (in hand or on the battlefield). Combos you can assemble rise to the top. Your picks are kept on this device until you press New game.</p>
      )}

      {data.maybeboard_completes.length > 0 && mode === "build" && (
        <section className="combo-section">
          <h4>Your maybeboard would complete {data.maybeboard_completes.length === 1 ? "a combo" : `${data.maybeboard_completes.length} combos`}</h4>
          <p className="muted small pad-h-none">Promoting these maybeboard cards adds a combo to the deck. Check it fits the power level you want.</p>
          {data.maybeboard_completes.map((c) => <ComboCardView key={c.id} c={c} mode="build" onOpen={open} />)}
        </section>
      )}

      <section className="combo-section">
        <h4>In this deck</h4>
        {included.length === 0 ? (
          <p className="muted">No complete combos. Commander Spellbook knows of {data.almost_total} that are one card away.</p>
        ) : (
          included.map((c) => <ComboCardView key={c.id} c={c} mode={mode} have={have} onToggle={toggle} onOpen={open} />)
        )}
      </section>

      {mode === "build" && data.almost.length > 0 && (
        <section className="combo-section">
          <h4>One card away <span className="muted">{data.almost.length < data.almost_total ? `top ${data.almost.length} of ${data.almost_total}` : data.almost_total}</span></h4>
          {data.almost.map((c) => <ComboCardView key={c.id} c={c} mode="build" onAddMissing={addMissing} onOpen={open} />)}
          {data.almost_other_colors > 0 && (
            <p className="muted small">{data.almost_other_colors} more need cards outside this deck's colors.</p>
          )}
        </section>
      )}

      <p className="pad-h muted small attribution">
        Combo data from <a href={data.source.url} target="_blank" rel="noreferrer">{data.source.name}</a>.
      </p>
    </div>
    {selected && <CardDetail name={selected} card={card} onClose={() => setSelected(null)} />}
    </div>
  );
}
