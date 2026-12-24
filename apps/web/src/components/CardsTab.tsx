import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { ManaCost } from "../brand";
import type { Board, Deck } from "../types";
import { browserFontPx } from "../util";
import { GROUP_BY, GROUP_LABEL, SORT_BY, SORT_LABEL, groupCards, type Group, type GroupBy, type SortBy } from "../cardGroups";
import type { DeckOps } from "./DeckView";
import CardTile from "./CardTile";
import CardDetail from "./CardDetail";
import CardNameInput from "./CardNameInput";
import QtyStepper from "./QtyStepper";
import SearchPanel from "./SearchPanel";
import TextColumns from "./TextColumns";
import { useToast } from "./Toast";
import { acceptsDrag, blockDropZone, dragSource, externalText, externalUrls, readDrag } from "../dnd";
import { ScaleControl, useStoredChoice, useViewScale, type View } from "./viewScale";
import { useContextMenu } from "./ContextMenu";
import TokensPanel from "./TokensPanel";
import { cardMenuItems, isCommanderCandidate } from "../cardMenu";

function BlockChips({ deck, name, ops }: { deck: Deck; name: string; ops: DeckOps }) {
  const [newBlock, setNewBlock] = useState("");
  const toggle = (block: string, on: boolean) => ops.setBlock(block, name, on);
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
  const [groupBy, setGroupBy] = useStoredChoice<GroupBy>("dh.cardsGroupBy", "type", GROUP_BY);
  const [sortBy, setSortBy] = useStoredChoice<SortBy>("dh.cardsSortBy", "cmc", SORT_BY);
  const toast = useToast();
  useEffect(() => { if (focus) setSelected({ name: focus.name, board: focus.board }); }, [focus]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [overBoard, setOverBoard] = useState<Board | null>(null);
  const [overBlock, setOverBlock] = useState<string | null>(null);
  const contextMenu = useContextMenu();
  /** Right-click on a card: the detail pane's actions without opening it. */
  const cardMenu = (name: string, board: Board | "commanders") => (e: React.MouseEvent) =>
    contextMenu.open(e, cardMenuItems(deck, ops, name, board, {
      onOpen: () => setSelected({ name, board }),
      onGone: () => setSelected((s) => (s?.name === name && s.board === board ? null : s)),
    }));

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

  const main = useMemo(() => groupCards(deck, "mainboard", groupBy, sortBy), [deck, groupBy, sortBy]);
  const maybe = useMemo(() => groupCards(deck, "maybeboard", groupBy, sortBy), [deck, groupBy, sortBy]);
  const side = useMemo(() => groupCards(deck, "sideboard", groupBy, sortBy), [deck, groupBy, sortBy]);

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

  const stepper = (name: string, qty: number, board: Board, extra: Partial<React.ComponentProps<typeof QtyStepper>> = {}) => (
    <QtyStepper key={`${board}:${name}`} qty={qty} onChange={(n) => ops.setQty(name, n, board)} {...extra} />
  );
  const moveAction = (name: string, board: Board) => board === "mainboard" ? (
    <button title="Move to maybeboard" onClick={(e) => { e.stopPropagation(); ops.move([name], "mainboard", "maybeboard"); }}>→ maybe</button>
  ) : (
    <button title="Move to mainboard" onClick={(e) => { e.stopPropagation(); ops.move([name], board, "mainboard"); }}>→ main</button>
  );
  const tileActions = (name: string, qty: number, board: Board) => <>{stepper(name, qty, board)}{moveAction(name, board)}</>;

  /** Text view: name + cost rows flowing through CSS columns (like Moxfield's text view). */
  const textRow = (e: Group["entries"][number], board: Board | "commanders", block?: string) => (
    <div
      key={e.name}
      className={`text-row ${selected?.name === e.name ? "active" : ""}`}
      title={e.name}
      onClick={() => setSelected({ name: e.name, board })}
      onContextMenu={cardMenu(e.name, board)}
      {...(board !== "commanders" ? dragSource(e.name, board, block) : {})}
    >
      <span className="qty">{e.qty}</span>
      <span className="name">{e.name}</span>
      {e.also && <span className="mdfc-tag" title={`Double-faced: also listed under ${e.also}`}>MDFC</span>}
      <ManaCost cost={e.card?.mana_cost} size={12 * effScale * (browserFontPx() / 16)} />
      {board !== "commanders" && stepper(e.name, e.qty, board, { className: "text-qty" })}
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
              <div key={e.name} {...dragSource(e.name, board, g.block)} onContextMenu={cardMenu(e.name, board)}>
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
                <tr key={e.name} {...dragSource(e.name, board, g.block)} className={selected?.name === e.name ? "active" : ""} onClick={() => setSelected({ name: e.name, board })} onContextMenu={cardMenu(e.name, board)}>
                  <td className="qty">{stepper(e.name, e.qty, board)}</td>
                  <td className="name">{e.name}{e.also && <span className="mdfc-tag" title={`Double-faced: also listed under ${e.also}`}>MDFC</span>}</td>
                  <td className="cost"><ManaCost cost={e.card?.mana_cost} size={13 * effScale} /></td>
                  <td className="muted">{e.card?.type_line}</td>
                  <td className="muted right">{e.card?.usd != null ? `$${e.card.usd.toFixed(2)}` : ""}</td>
                  <td className="row-actions">{moveAction(e.name, board)}</td>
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
          <label className="row sort-pick" title="Group cards by">
            Group
            <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)} aria-label="Group cards by">
              {GROUP_BY.map((g) => <option key={g} value={g}>{GROUP_LABEL[g]}</option>)}
            </select>
          </label>
          <label className="row sort-pick" title="Order of the cards inside each group">
            Sort
            <select value={sortBy} onChange={(e) => setSortBy(e.target.value as SortBy)} aria-label="Sort cards by">
              {SORT_BY.map((k) => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}
            </select>
          </label>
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
        <TokensPanel deck={deck} />
      </div>

      {contextMenu.menu}
      {searchOpen && <SearchPanel deck={deck} ops={ops} onClose={() => setSearchOpen(false)} />}

      {selected && (
        <CardDetail
          name={selected.name}
          card={selCard}
          onClose={() => setSelected(null)}
          extra={
            <>
              {selected.board !== "commanders" && (
                <div className="row detail-qty" title={`Copies in the ${selected.board}`}>
                  Copies
                  {stepper(selected.name, deck.boards[selected.board]?.[selected.name] ?? 0, selected.board, { editable: true, hotkeys: true })}
                  <span className="muted small">+ / − keys</span>
                </div>
              )}
              {(selected.board === "mainboard" || selected.board === "commanders") && <BlockChips deck={deck} name={selected.name} ops={ops} />}
            </>
          }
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
