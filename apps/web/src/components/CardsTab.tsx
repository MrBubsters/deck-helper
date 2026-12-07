import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { ManaCost } from "../brand";
import type { Board, Card, Deck } from "../types";
import { TYPE_ORDER, browserFontPx, primaryType } from "../util";
import type { DeckOps } from "./DeckView";
import CardTile from "./CardTile";
import CardDetail from "./CardDetail";
import CardNameInput from "./CardNameInput";
import SearchPanel from "./SearchPanel";
import TextColumns from "./TextColumns";
import { useToast } from "./Toast";
import { acceptsDrag, blockDropZone, dragSource, externalText, externalUrls, readDrag } from "../dnd";
import { ScaleControl, useStoredChoice, useViewScale, type View } from "./viewScale";

/** `also`: the other group a double-faced spell/land card is listed under too. */
/** `block`: the block's real name when grouping by block (a drop on the group adds the card to that block). */
type Group = { type: string; block?: string; entries: { name: string; qty: number; card?: Card; also?: string }[] };

function groupBoard(deck: Deck, board: Board): Group[] {
  const groups = new Map<string, Group>();
  for (const [name, qty] of Object.entries(deck.boards[board] || {})) {
    const card = deck.cards?.[name];
    const t = primaryType(card);
    const add = (type: string, also?: string) => {
      if (!groups.has(type)) groups.set(type, { type, entries: [] });
      groups.get(type)!.entries.push({ name, qty, card, ...(also ? { also } : {}) });
    };
    // Modal double-faced spell // land cards (Agadeem's Awakening) are listed under their spell type and under Land.
    const landBack = card?.layout === "modal_dfc" && t !== "Land" && (card.type_line || "").split("//")[1]?.includes("Land");
    add(t, landBack ? "Land" : undefined);
    if (landBack) add("Land", t);
  }
  for (const g of groups.values()) g.entries.sort((a, b) => (a.card?.cmc ?? 99) - (b.card?.cmc ?? 99) || a.name.localeCompare(b.name));
  return TYPE_ORDER.filter((t) => groups.has(t)).map((t) => groups.get(t)!);
}

/** Legendary creatures, Backgrounds, and anything whose text says it can be your commander. */
function isCommanderCandidate(card?: Card): boolean {
  if (!card) return false;
  const front = (card.type_line || "").split("//")[0];
  if (/can be your commander/i.test(card.oracle_text || "")) return true;
  return front.includes("Legendary") && (front.includes("Creature") || front.includes("Background"));
}

function groupByBlock(deck: Deck): Group[] {
  const main = deck.boards.mainboard || {};
  const out: Group[] = [];
  const tagged = new Set<string>();
  for (const b of deck.blocks || []) {
    const entries = b.cards.filter((n) => n in main).map((n) => ({ name: n, qty: main[n], card: deck.cards?.[n] }));
    entries.forEach((e) => tagged.add(e.name));
    out.push({ type: b.suggested ? `${b.name} (suggested)` : b.name, block: b.name, entries }); // empty blocks stay as drop targets
  }
  const rest = Object.keys(main).filter((n) => !tagged.has(n)).map((n) => ({ name: n, qty: main[n], card: deck.cards?.[n] }));
  if (rest.length) out.push({ type: "Untagged", entries: rest });
  for (const g of out) g.entries.sort((a, b) => (a.card?.cmc ?? 99) - (b.card?.cmc ?? 99) || a.name.localeCompare(b.name));
  return out;
}

function BlockChips({ deck, name, ops }: { deck: Deck; name: string; ops: DeckOps }) {
  const [newBlock, setNewBlock] = useState("");
  const toggle = async (block: string, on: boolean) => {
    await api.editBlock(deck.slug, on ? { name: block, add: [name] } : { name: block, remove: [name] });
    await ops.refresh();
  };
  return (
    <div className="block-chips">
      <h4>Blocks</h4>
      <div className="row gap wrap">
        {(deck.blocks || []).map((b) => {
          const on = b.cards.includes(name);
          return (
            <button key={b.name} className={`chip-toggle ${on ? "on" : ""} ${b.suggested ? "suggested" : ""}`} title={b.purpose} onClick={() => toggle(b.name, !on)}>
              {on ? "✓ " : "+ "}{b.name}
            </button>
          );
        })}
      </div>
      <form
        className="row gap"
        onSubmit={async (e) => {
          e.preventDefault();
          if (newBlock.trim()) {
            await toggle(newBlock.trim(), true);
            setNewBlock("");
          }
        }}
      >
        <input className="grow" value={newBlock} onChange={(e) => setNewBlock(e.target.value)} placeholder="New block…" />
      </form>
    </div>
  );
}

export default function CardsTab({ deck, ops, focus }: { deck: Deck; ops: DeckOps; /** Opens a card's detail pane (set from outside, e.g. clicking a commander in the deck header). */ focus?: { name: string; board: Board | "commanders"; n: number } | null }) {
  const [selected, setSelected] = useState<{ name: string; board: Board | "commanders" } | null>(null);
  const [addName, setAddName] = useState("");
  const [addBoard, setAddBoard] = useState<Board>("mainboard");
  const [view, setView] = useStoredChoice<View>("dh.cardsView", "grid", ["grid", "text", "list"]);
  const { scale, effScale, setScale } = useViewScale("dh.cardsScale.v2", view);
  const [groupBy, setGroupBy] = useStoredChoice<"type" | "block">("dh.cardsGroupBy", "type", ["type", "block"]);
  const toast = useToast();
  useEffect(() => { if (focus) setSelected({ name: focus.name, board: focus.board }); }, [focus]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [overBoard, setOverBoard] = useState<Board | null>(null);
  const [overBlock, setOverBlock] = useState<string | null>(null);

  // Track any card drag so empty boards can show up as drop targets.
  useEffect(() => {
    const start = (e: DragEvent) => setDragging(Array.from(e.dataTransfer?.types ?? []).includes("application/x-deck-helper-card"));
    const end = () => { setDragging(false); setOverBoard(null); setOverBlock(null); };
    window.addEventListener("dragstart", start);
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => { window.removeEventListener("dragstart", start); window.removeEventListener("dragend", end); window.removeEventListener("drop", end); };
  }, []);

  // A drop that misses every board must never navigate the page to the dropped image/link; treat it as "add to mainboard".
  useEffect(() => {
    const over = (e: DragEvent) => {
      if (Array.from(e.dataTransfer?.types ?? []).some((t) => t === "text/uri-list" || t === "text/html" || t === "text/plain")) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      toast.error("Drop onto a board (Mainboard, Maybeboard or Sideboard) to add a card.");
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", drop); };
  }, [toast]);

  /** Drop zone props for a board: dragged cards are added (from search) or moved (from another board). */
  const dropZone = (board: Board) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!acceptsDrag(e)) return;
      e.preventDefault();
      // Don't force an effect: a link/image dragged from another page may only allow "link", and a mismatch cancels the drop.
      setOverBoard(board);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setOverBoard((b) => (b === board ? null : b));
    },
    onDrop: async (e: React.DragEvent) => {
      e.preventDefault(); // stops the browser navigating to a dropped image/link
      const p = readDrag(e);
      setOverBoard(null);
      setDragging(false);
      if (!p) {
        // Dragged in from another tab (e.g. a card image on scryfall.com).
        const urls = externalUrls(e);
        const text = externalText(e);
        const card = urls.length ? await api.resolveDrop(urls).catch(() => null) : null;
        if (card) ops.add([card.name], board, "added by dragging from Scryfall");
        else if (text) ops.add([text], board, "added by dragging text into the web editor");
        else toast.error("That doesn't look like a Scryfall or EDHREC card image or link.");
        return;
      }
      if (p.from === "search") ops.add([p.name], board, "added from search in web editor");
      else if (p.from !== "commanders" && p.from !== board) ops.move([p.name], p.from, board, "moved by drag and drop");
    },
  });
  /** A block group (Cards grouped by block) is its own drop target: the card joins that block (Shift: leaves its old one). */
  const blockZone = (g: Group) =>
    g.block
      ? blockDropZone(
          overBlock === g.block,
          (v) => { setOverBlock(v ? g.block! : null); if (v) setOverBoard(null); },
          (c, move) => { setDragging(false); ops.toBlock(g.block!, c.name, c.from, move ? c.block : undefined); },
          () => toast.error("That doesn't look like a Scryfall or EDHREC card image or link."),
        )
      : {};
  const blockClass = (g: Group) => (g.block ? ` block-drop ${dragging ? "armed" : ""} ${overBlock === g.block ? "over" : ""}` : "");
  const zoneClass = (board: Board) => `board-zone ${dragging ? "armed" : ""} ${overBoard === board ? "over" : ""}`;

  const main = useMemo(() => (groupBy === "block" ? groupByBlock(deck) : groupBoard(deck, "mainboard")), [deck, groupBy]);
  const maybe = useMemo(() => groupBoard(deck, "maybeboard"), [deck]);
  const side = useMemo(() => groupBoard(deck, "sideboard"), [deck]);

  const submitAdd = async (name: string) => {
    if (!name.trim()) return;
    await ops.add([name.trim()], addBoard);
    setAddName("");
  };

  const selCard = selected ? deck.cards?.[selected.name] : undefined;
  const candidates = useMemo(
    () => Object.keys(deck.boards.mainboard).filter((n) => isCommanderCandidate(deck.cards?.[n])).sort().slice(0, 12),
    [deck],
  );

  const tileActions = (name: string, qty: number, board: Board) => (
    <>
      <button title="Remove one" onClick={() => ops.setQty(name, qty - 1, board)}>−</button>
      <span>{qty}</span>
      <button title="Add one" onClick={() => ops.setQty(name, qty + 1, board)}>+</button>
      {board === "mainboard" ? (
        <button title="Move to maybeboard" onClick={() => ops.move([name], "mainboard", "maybeboard")}>→ maybe</button>
      ) : (
        <button title="Move to mainboard" onClick={() => ops.move([name], board, "mainboard")}>→ main</button>
      )}
    </>
  );

  /** Text view: name + cost rows flowing through CSS columns (like Moxfield's text view). */
  const textRow = (e: Group["entries"][number], board: Board | "commanders", block?: string) => (
    <div
      key={e.name}
      className={`text-row ${selected?.name === e.name ? "active" : ""}`}
      title={e.name}
      onClick={() => setSelected({ name: e.name, board })}
      {...(board !== "commanders" ? dragSource(e.name, board, block) : {})}
    >
      <span className="qty">{e.qty}</span>
      <span className="name">{e.name}</span>
      {e.also && <span className="mdfc-tag" title={`Double-faced: also listed under ${e.also}`}>MDFC</span>}
      <ManaCost cost={e.card?.mana_cost} size={12 * effScale * (browserFontPx() / 16)} />
    </div>
  );

  const renderTextGroups = (groups: Group[], board: Board, commanders?: Group) => {
    const sections: { g: Group; board: Board | "commanders" }[] = groups.map((g) => ({ g, board }));
    if (commanders?.entries.length) sections.unshift({ g: commanders, board: "commanders" });
    // Categories stay whole; TextColumns fits as many balanced columns as the width allows.
    return (
      <TextColumns
        items={sections}
        scale={effScale}
        rows={({ g }) => g.entries.length}
        render={({ g, board }) => (
          <section key={`${board}:${g.type}`} className={`text-group${blockClass(g)}`} {...blockZone(g)}>
            <h4>
              {g.type} <span className="muted">{g.entries.reduce((s, e) => s + e.qty, 0)}</span>
            </h4>
            {g.entries.map((e) => textRow(e, board, g.block))}
            {g.block && g.entries.length === 0 && <p className="muted small">Drop cards here</p>}
          </section>
        )}
      />
    );
  };

  const renderGroups = (groups: Group[], board: Board) =>
    view === "text" ? renderTextGroups(groups, board) : groups.map((g) => (
      <section key={g.type} className={`group${blockClass(g)}`} {...blockZone(g)}>
        <h4>
          {g.type} <span className="muted">{g.entries.reduce((s, e) => s + e.qty, 0)}</span>
        </h4>
        {view === "grid" ? (
          <div className="grid">
            {g.entries.map((e) => (
              <div key={e.name} {...dragSource(e.name, board, g.block)}>
              <CardTile
                name={e.name}
                card={e.card}
                qty={e.qty}
                badge={e.also ? "MDFC" : undefined}
                onClick={() => setSelected({ name: e.name, board })}
                actions={tileActions(e.name, e.qty, board)}
              />
              </div>
            ))}
          </div>
        ) : (
          <table className="list">
            <tbody>
              {g.entries.map((e) => (
                <tr key={e.name} {...dragSource(e.name, board, g.block)} className={selected?.name === e.name ? "active" : ""} onClick={() => setSelected({ name: e.name, board })}>
                  <td className="qty">{e.qty}</td>
                  <td className="name">{e.name}{e.also && <span className="mdfc-tag" title={`Double-faced: also listed under ${e.also}`}>MDFC</span>}</td>
                  <td className="cost"><ManaCost cost={e.card?.mana_cost} size={13 * effScale} /></td>
                  <td className="muted">{e.card?.type_line}</td>
                  <td className="muted right">{e.card?.usd != null ? `$${e.card.usd.toFixed(2)}` : ""}</td>
                  <td className="row-actions">{tileActions(e.name, e.qty, board)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {g.block && g.entries.length === 0 && <p className="muted small">Drop cards here</p>}
      </section>
    ));

  return (
    <div className={`cards-tab ${selected ? "with-detail" : ""} ${searchOpen ? "with-search" : ""}`}>
      <div className="cards-main" style={{ "--scale": effScale } as React.CSSProperties}>
        <div className="toolbar">
          <div className="add-box">
            <CardNameInput value={addName} onChange={setAddName} onSubmit={submitAdd} placeholder="Add a card… (Enter)" />
            <select value={addBoard} onChange={(e) => setAddBoard(e.target.value as Board)}>
              <option value="mainboard">to mainboard</option>
              <option value="maybeboard">to maybeboard</option>
              <option value="sideboard">to sideboard</option>
            </select>
            <button className="btn primary" onClick={() => submitAdd(addName)}>Add</button>
          </div>
          <div className="seg" title="Group cards by">
            <button className={groupBy === "type" ? "active" : ""} onClick={() => setGroupBy("type")}>Type</button>
            <button className={groupBy === "block" ? "active" : ""} onClick={() => setGroupBy("block")}>Block</button>
          </div>
          <div className="seg">
            <button className={view === "grid" ? "active" : ""} onClick={() => setView("grid")}>Art</button>
            <button className={view === "text" ? "active" : ""} onClick={() => setView("text")} title="Compact multi-column list: name and mana cost">Text</button>
            <button className={view === "list" ? "active" : ""} onClick={() => setView("list")}>List</button>
          </div>
          <button className={`btn ${searchOpen ? "primary" : ""}`} onClick={() => setSearchOpen((v) => !v)} title="Search Scryfall and drag cards into the deck">Search</button>
          <ScaleControl view={view} scale={scale} onChange={setScale} />
        </div>

        {deck.not_found && deck.not_found.length > 0 && (
          <div className="banner warn">Not recognised on Scryfall: {deck.not_found.join(", ")}. Fix the spelling or remove them.</div>
        )}

        {deck.format_rules.commander && deck.commanders.length === 0 && (
          <div className="banner warn">
            <div><b>No commander set.</b> Pick one from the deck (it moves out of the 99), or click any card and choose “Make commander”.</div>
            {candidates.length > 0 && (
              <div className="row gap wrap" style={{ marginTop: "0.5rem" }}>
                {candidates.map((n) => (
                  <button key={n} className="btn small" onClick={() => ops.setCommanders([n])}>{n}</button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className={zoneClass("mainboard")} {...dropZone("mainboard")}>
          {view === "text" ? renderTextGroups(main, "mainboard") : renderGroups(main, "mainboard")}
          {main.length === 0 && <p className="muted pad">Drop cards here to add them to the mainboard.</p>}
        </div>

        {(maybe.length > 0 || dragging || searchOpen) && (
          <div className={`board-split ${zoneClass("maybeboard")}`} {...dropZone("maybeboard")}>
            <h3>Maybeboard <span className="muted">{Object.values(deck.boards.maybeboard).reduce((a, b) => a + b, 0)}</span></h3>
            {renderGroups(maybe, "maybeboard")}
            {maybe.length === 0 && <p className="muted pad">Drop cards here to consider them later.</p>}
          </div>
        )}
        {(side.length > 0 || dragging) && (
          <div className={`board-split ${zoneClass("sideboard")}`} {...dropZone("sideboard")}>
            <h3>Sideboard</h3>
            {renderGroups(side, "sideboard")}
            {side.length === 0 && <p className="muted pad">Drop cards here for the sideboard.</p>}
          </div>
        )}
      </div>

      {searchOpen && <SearchPanel deck={deck} ops={ops} onClose={() => setSearchOpen(false)} />}

      {selected && (
        <CardDetail
          name={selected.name}
          card={selCard}
          onClose={() => setSelected(null)}
          extra={selected.board === "mainboard" || selected.board === "commanders" ? <BlockChips deck={deck} name={selected.name} ops={ops} /> : undefined}
          actions={
            selected.board === "commanders" ? (
              <>
              <button
                className="btn"
                onClick={() => { ops.setCommanders(deck.commanders.filter((c) => c !== selected.name)); setSelected(null); }}
              >
                Remove as commander (back to the 99)
              </button>
              <button className="btn" onClick={() => ops.setCover({ card: selected.name })}>Use as deck art</button>
              </>
            ) : (
              <>
                {deck.format_rules.commander && selected.board === "mainboard" && isCommanderCandidate(selCard) && (
                  <>
                    <button className="btn primary" onClick={() => { ops.setCommanders([selected.name]); setSelected(null); }}>
                      {deck.commanders.length ? "Replace commander with this" : "Make commander"}
                    </button>
                    {deck.commanders.length === 1 && (
                      <button className="btn" onClick={() => { ops.setCommanders([...deck.commanders, selected.name]); setSelected(null); }}>
                        Add as partner / background
                      </button>
                    )}
                  </>
                )}
                {selected.board !== "mainboard" && (
                  <button className="btn primary" onClick={() => ops.move([selected.name], selected.board as Board, "mainboard")}>Move to mainboard</button>
                )}
                {selected.board !== "maybeboard" && (
                  <button className="btn" onClick={() => ops.move([selected.name], selected.board as Board, "maybeboard")}>Move to maybeboard</button>
                )}
                <button className="btn" onClick={() => ops.setCover({ card: selected.name })}>Use as deck art</button>
                <button className="btn danger" onClick={() => { ops.remove([selected.name], selected.board as Board); setSelected(null); }}>Remove</button>
              </>
            )
          }
        />
      )}
    </div>
  );
}
