import type { Card } from "../types";

interface Props {
  name: string;
  card?: Card;
  qty?: number;
  badge?: string;
  dim?: boolean;
  onClick?: () => void;
  /** Hover action bar. */
  actions?: React.ReactNode;
  size?: "sm" | "md";
}

export default function CardTile({ name, card, qty, badge, dim, onClick, actions, size = "md" }: Props) {
  const img = card?.images?.normal || card?.images?.small;
  return (
    <div className={`tile ${size} ${dim ? "dim" : ""}`} title={name}>
      <div className="tile-img" onClick={onClick}>
        {img ? (
          <img src={img} alt={name} loading="lazy" draggable={false} />
        ) : (
          <div className="tile-fallback">
            <div>{name}</div>
            {card?.type_line && <div className="muted small">{card.type_line}</div>}
          </div>
        )}
        {qty != null && qty > 1 && <span className="tile-qty">×{qty}</span>}
        {badge && <span className="tile-badge">{badge}</span>}
        {card?.game_changer && <span className="tile-gc" title="Game Changer">GC</span>}
      </div>
      {actions && <div className="tile-actions">{actions}</div>}
    </div>
  );
}
