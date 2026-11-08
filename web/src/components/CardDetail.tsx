import { useState } from "react";
import type { Card } from "../types";
import { manaPips, money } from "../util";

interface Props {
  name: string;
  card?: Card;
  extra?: React.ReactNode;
  actions?: React.ReactNode;
  onClose: () => void;
}

export default function CardDetail({ name, card, extra, actions, onClose }: Props) {
  const [back, setBack] = useState(false);
  const img = back && card?.images?.back ? card.images.back : card?.images?.normal;
  return (
    <aside className="detail">
      <button className="detail-close" onClick={onClose} aria-label="Close">
        ×
      </button>
      {img ? <img className="detail-img" src={img} alt={name} /> : <div className="detail-noimg">{name}</div>}
      {card?.images?.back && (
        <button className="btn small" onClick={() => setBack((b) => !b)}>
          Flip
        </button>
      )}
      <h3>{card?.name || name}</h3>
      {card && (
        <>
          <div className="row gap">
            <span className="pips">
              {manaPips(card.mana_cost).map((p, i) => (
                <span key={i} className={`pip pip-${p.replace(/[^A-Z0-9]/gi, "").toLowerCase()}`}>
                  {p}
                </span>
              ))}
            </span>
            <span className="muted">{card.type_line}</span>
          </div>
          <pre className="oracle">{card.oracle_text}</pre>
          <div className="kv">
            {card.power != null && (
              <span>
                P/T <b>{card.power}/{card.toughness}</b>
              </span>
            )}
            <span>
              Price <b>{money(card.usd)}</b>
            </span>
            <span>
              EDHREC rank <b>{card.edhrec_rank ?? "—"}</b>
            </span>
            {card.game_changer && <span className="tag gc">Game Changer</span>}
            {!card.commander_legal && <span className="tag bad">Not Commander-legal</span>}
          </div>
          {card.scryfall_uri && (
            <a className="muted small" href={card.scryfall_uri} target="_blank" rel="noreferrer">
              Open on Scryfall ↗
            </a>
          )}
        </>
      )}
      {extra}
      {actions && <div className="detail-actions">{actions}</div>}
    </aside>
  );
}
