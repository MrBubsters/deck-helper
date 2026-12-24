import { useEffect, useState } from "react";
import { api } from "../api";
import type { Deck, DeckToken } from "../types";

/** The tokens and emblems the deck's cards can make (Scryfall related cards): what to bring to the table. */
export default function TokensPanel({ deck }: { deck: Deck }) {
  const [tokens, setTokens] = useState<DeckToken[] | null>(null);
  const [error, setError] = useState("");
  // Only the commanders and the main deck make tokens here, so look them up again only when those cards change.
  const makers = [...deck.commanders, ...Object.keys(deck.boards.mainboard)].sort().join("\n");
  useEffect(() => {
    let live = true;
    api.tokens(deck.slug).then((r) => live && (setTokens(r.tokens), setError(""))).catch((e) => live && setError((e as Error).message));
    return () => { live = false; };
  }, [deck.slug, makers]);

  return (
    <div className="board-split tokens-panel">
      <h3>Tokens {tokens && <span className="muted">{tokens.length} to bring</span>}</h3>
      {error && <div className="banner warn">{error}</div>}
      {!tokens && !error && <p className="muted small">Looking up tokens…</p>}
      {tokens?.length === 0 && <p className="muted small">None of this deck's cards make a token that Scryfall lists.</p>}
      {tokens && tokens.length > 0 && (
        <>
          <p className="muted small">Tokens and emblems this deck's cards can make, with the cards that make them.</p>
          <ul className="tk-list">
            {tokens.map((t) => (
              <li key={t.scryfall_id ?? `${t.name}|${t.type_line}`} title={t.oracle_text || undefined}>
                {t.image ? <img src={t.image} alt="" loading="lazy" /> : <span className="tk-blank" />}
                <div>
                  <b>{t.name}{t.power != null && <span className="tk-pt"> {t.power}/{t.toughness}</span>}</b>
                  <div className="small muted">{t.type_line?.replace(/^Token\s+/, "")}</div>
                  <div className="small tk-from">{t.from.join(", ")}</div>
                </div>
              </li>
            ))}
          </ul>
          <p className="muted small">Copies of other cards and tokens Scryfall doesn't link to a card aren't listed.</p>
        </>
      )}
    </div>
  );
}
