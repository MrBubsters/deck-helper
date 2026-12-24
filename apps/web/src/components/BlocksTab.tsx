import { useEffect, useState } from "react";
import { api } from "../api";
import { ManaCost } from "../brand";
import type { Block, BlocksResult, Deck } from "../types";
import { browserFontPx, money } from "../util";
import type { DeckOps } from "./DeckView";
import BlockOverlap from "./BlockOverlap";
import { useCardPane, type CardPane } from "./cardPane";
import CardTile from "./CardTile";
import { useToast } from "./Toast";
import { blockDropZone, dragSource } from "../dnd";
import { ScaleControl, useStoredChoice, useViewScale, type View } from "./viewScale";
import { useContextMenu } from "./ContextMenu";
import { blockMenuItems, cardMenuItems } from "../cardMenu";

/** Right-click handler for a card; `block` is the block section it was clicked in, if any. */
type CardMenu = (name: string, block?: string) => (e: React.MouseEvent) => void;

export const SUGGEST_BLOCKS_PROMPT =
  "Suggest blocks for this deck. Read the plan and every card first. Sort the cards into draw, ramp, removal, board wipes " +
  "and protection, then add blocks for what this deck's plan needs. Keep every block name to one or two words. " +
  "Save them as suggestions with set_blocks, then give me a short overview.";

interface Props {
  deck: Deck;
  ops: DeckOps;
  agentAvailable: boolean;
  onAskAgent: (prompt: string) => void;
}

export default function BlocksTab({ deck, ops, agentAvailable, onAskAgent }: Props) {
  const [data, setData] = useState<BlocksResult | null>(null);
  const [newName, setNewName] = useState("");
  const [view, setView] = useStoredChoice<View>("dh.blocksView", "grid", ["grid", "text", "list"]);
  // The Overlap view replaces the block sections; Art/Text/List is remembered separately for when it is left.
  const [overlapView, setOverlapView] = useStoredChoice<"on" | "off">("dh.blocksOverlap", "off", ["on", "off"]);
  const showOverlap = overlapView === "on";
  const showCards = (v: View) => { setView(v); setOverlapView("off"); };
  const { scale, effScale, setScale } = useViewScale("dh.blocksScale", view);
  const toast = useToast();

  const load = () => api.getBlocks(deck.slug).then(setData).catch((e) => toast.error(e.message));

  // A link/image dropped next to a block must never navigate the page away.
  useEffect(() => {
    const over = (e: DragEvent) => {
      if (Array.from(e.dataTransfer?.types ?? []).some((t) => t === "text/uri-list" || t === "text/html" || t === "text/plain")) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      toast.error("Drop the card onto a block to add it there.");
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", drop); };
  }, [toast]);
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deck]);

  const contextMenu = useContextMenu();
  const cardPane = useCardPane(deck);
  /** Right-click on a card: its deck actions, by where it sits (commander, mainboard, or a name only a block still lists). */
  const cardMenu: CardMenu = (name, block) => (e) => {
    const board = deck.commanders.includes(name) ? "commanders" : name in deck.boards.mainboard ? "mainboard" : null;
    const [first, ...rest] = board ? cardMenuItems(deck, ops, name, board) : [{ label: "Blocks", children: blockMenuItems(deck, ops, name) }];
    if (!block) return contextMenu.open(e, [first, ...rest]);
    contextMenu.open(e, [{ label: `Remove from “${block}”`, run: () => ops.setBlock(block, name, false) }, { ...first, sep: true }, ...rest]);
  };

  const act = async (p: Promise<unknown>) => {
    try {
      await p;
      await ops.refresh(); // reloads the deck, which reloads this tab
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  if (!data) return <div className="tab-status pad muted">Loading…</div>;

  const suggested = data.blocks.filter((b) => b.suggested);
  const deckCards = [...deck.commanders, ...Object.keys(deck.boards.mainboard)].sort();
  const overlap = (name: string) => data.card_blocks[name]?.length || 0;

  return (
    <div className={cardPane.hostClass}>
    <div className="blocks" style={{ "--scale": effScale } as React.CSSProperties}>
      <div className="blocks-bar">
        <div>
          <b>{data.blocks.length}</b> blocks · <b>{data.untagged.length}</b> untagged cards
          <div className="muted small">Blocks are overlapping groups of cards that each achieve one goal. Most cards belong to several. Drag a card onto a block to add it (hold Shift to move it out of its old block).</div>
        </div>
        <div className="row gap wrap">
          {suggested.length > 0 && (
            <>
              <button className="btn primary" onClick={() => act(api.reviewBlocks(deck.slug, {}))}>Accept {suggested.length} suggestion{suggested.length > 1 ? "s" : ""}</button>
              <button className="btn" onClick={() => act(api.reviewBlocks(deck.slug, { accept: [], dismiss_rest: true }))}>Dismiss suggestions</button>
            </>
          )}
          <div className="seg" title="How cards are shown in each block">
            <button className={!showOverlap && view === "grid" ? "active" : ""} onClick={() => showCards("grid")}>Art</button>
            <button className={!showOverlap && view === "text" ? "active" : ""} onClick={() => showCards("text")} title="Compact list: name and mana cost">Text</button>
            <button className={!showOverlap && view === "list" ? "active" : ""} onClick={() => showCards("list")}>List</button>
            <button className={showOverlap ? "active" : ""} onClick={() => setOverlapView("on")} title="Cards that are in two or more blocks, and which blocks">Overlap</button>
          </div>
          {!showOverlap && <ScaleControl view={view} scale={scale} onChange={setScale} />}
          <button
            className="btn"
            disabled={!agentAvailable}
            title={agentAvailable ? "" : "Configure the agent first (see the Agent panel)"}
            onClick={() => onAskAgent(SUGGEST_BLOCKS_PROMPT)}
          >
            ✦ Suggest blocks with AI
          </button>
        </div>
      </div>

      {data.blocks.length === 0 && (
        <div className="pad muted">
          No blocks yet. Ask the agent to suggest some, create one below, or import a list with Moxfield <code>#tags</code> /
          Archidekt categories.
        </div>
      )}

      {showOverlap && data.blocks.length > 0 && <BlockOverlap blocks={data.blocks} deck={deck} onMenu={(name) => cardMenu(name)} cardPane={cardPane} />}
      {!showOverlap && data.blocks.map((b) => (
        <BlockSection key={b.name} slug={deck.slug} block={b} deck={deck} deckCards={deckCards} overlap={overlap} act={act} view={view} scale={effScale} ops={ops} onMenu={cardMenu} cardPane={cardPane} />
      ))}
      {contextMenu.menu}

      {!showOverlap && (
        <form
          className="row gap pad-h new-block"
          onSubmit={(e) => {
            e.preventDefault();
            if (newName.trim()) act(api.editBlock(deck.slug, { name: newName.trim(), accept: true })).then(() => setNewName(""));
          }}
        >
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="New block name, e.g. Treasure engine" />
          <button className="btn" type="submit">Create block</button>
        </form>
      )}

      {!showOverlap && data.untagged.length > 0 && (
        <section className="block untagged">
          <div className="block-head">
            <h3>Untagged <span className="muted">{data.untagged.length}</span></h3>
            <span className="muted small">Cards that don't serve a block yet. Good candidates to cut, or a sign a block is missing.</span>
          </div>
          <BlockCards names={data.untagged} deck={deck} view={view} scale={effScale} overlap={overlap} onMenu={cardMenu} cardPane={cardPane} />
        </section>
      )}
    </div>
    {cardPane.pane}
    </div>
  );
}

/**
 * A block's cards in the chosen view: Art (card images), Text (name + cost in flowing columns) or List (table).
 * `onRemove` adds a remove action; `extra` (the add-card box) goes after the cards.
 */
function BlockCards({ names, deck, view, scale, overlap, onRemove, extra, block, onMenu, cardPane }: {
  names: string[];
  onMenu: CardMenu;
  /** Clicking a card shows it in the tab's card pane. */
  cardPane: CardPane;
  /** The block these cards are in (carried by drags so a Shift-drop can take a card out of it). */
  block?: string;
  deck: Deck;
  view: View;
  scale: number;
  overlap: (n: string) => number;
  onRemove?: (n: string) => void;
  extra?: React.ReactNode;
}) {
  const blocksOf = (n: string) => (overlap(n) > 1 ? `${overlap(n)} blocks` : undefined);
  /** Every card can be dragged to another block and right-clicked for its actions. */
  const drag = (n: string) => ({ ...dragSource(n, deck.commanders.includes(n) ? "commanders" : "mainboard", block), onContextMenu: onMenu(n, block) });
  if (view === "grid")
    return (
      <div className="grid block-grid">
        {names.map((n) => (
          <div key={n} {...drag(n)}>
            <CardTile
              name={n} card={deck.cards?.[n]} badge={blocksOf(n)} onClick={() => cardPane.toggle(n)}
              actions={onRemove && <button title="Remove from this block" onClick={() => onRemove(n)}>remove</button>}
            />
          </div>
        ))}
        {extra}
      </div>
    );
  if (view === "text")
    return (
      <>
        <div className="block-text">
          {names.map((n) => (
            <div key={n} className="text-row" title={n} {...drag(n)}>
              <span className="name" {...cardPane.opens(n)}>{n}</span>
              {blocksOf(n) && <span className="block-overlap" title="Blocks this card is in">{overlap(n)}</span>}
              <ManaCost cost={deck.cards?.[n]?.mana_cost} size={12 * scale * (browserFontPx() / 16)} />
              {onRemove && <button className="row-x" title="Remove from this block" onClick={() => onRemove(n)}>×</button>}
            </div>
          ))}
        </div>
        {extra && <div className="block-extra">{extra}</div>}
      </>
    );
  return (
    <>
      <table className="list block-list">
        <tbody>
          {names.map((n) => {
            const c = deck.cards?.[n];
            return (
              <tr key={n} {...drag(n)}>
                <td className="name"><span {...cardPane.opens(n)}>{n}</span></td>
                <td className="cost"><ManaCost cost={c?.mana_cost} size={13 * scale} /></td>
                <td className="muted">{c?.type_line}</td>
                <td className="muted right">{overlap(n) > 1 ? `${overlap(n)} blocks` : ""}</td>
                <td className="muted right">{c?.usd != null ? money(c.usd) : ""}</td>
                <td className="row-actions">{onRemove && <button title="Remove from this block" onClick={() => onRemove(n)}>remove</button>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {extra && <div className="block-extra">{extra}</div>}
    </>
  );
}

function BlockSection({ slug, block, deck, deckCards, overlap, act, view, scale, ops, onMenu, cardPane }: {
  ops: DeckOps;
  onMenu: CardMenu;
  cardPane: CardPane;
  slug: string;
  block: Block;
  deck: Deck;
  deckCards: string[];
  overlap: (n: string) => number;
  act: (p: Promise<unknown>) => Promise<void>;
  view: View;
  scale: number;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(block.name);
  const [purpose, setPurpose] = useState(block.purpose);
  const [adding, setAdding] = useState("");
  const [over, setOver] = useState(false);
  const toast = useToast();
  // Drop a card here (from another block, the untagged list or another page) to add it; Shift-drop moves it out of its old block.
  const drop = blockDropZone(
    over,
    setOver,
    (c, move) => ops.toBlock(block.name, c.name, c.from, move ? c.block : undefined),
    () => toast.error("That doesn't look like a Scryfall or EDHREC card image or link."),
  );
  const listId = `cards-${slug}-${block.name}`.replace(/\W+/g, "-");

  const save = () =>
    act(api.editBlock(slug, { name: block.name, rename: name !== block.name ? name : undefined, purpose })).then(() => setEditing(false));

  return (
    <section className={`block block-drop ${block.suggested ? "suggested" : ""} ${over ? "over" : ""}`} {...drop}>
      <div className="block-head">
        {editing ? (
          <div className="block-edit">
            <input value={name} onChange={(e) => setName(e.target.value)} />
            <input className="grow" value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="What this block achieves for the strategy" />
            <button className="btn small primary" onClick={save}>Save</button>
            <button className="btn small" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        ) : (
          <>
            <h3>
              {block.name} <span className="muted">{block.cards.length}</span>
              {block.suggested && <span className="tag gc">suggested</span>}
            </h3>
            <span className="block-purpose muted">{block.purpose || <i>No purpose written.</i>}</span>
            <span className="spacer" />
            <div className="row gap">
              {block.suggested && (
                <>
                  <button className="btn small primary" onClick={() => act(api.editBlock(slug, { name: block.name, accept: true }))}>Accept</button>
                  <button className="btn small" onClick={() => act(api.deleteBlock(slug, block.name))}>Dismiss</button>
                </>
              )}
              <button className="btn small ghost" onClick={() => setEditing(true)}>Edit</button>
              {!block.suggested && (
                <button className="btn small ghost danger" onClick={() => confirm(`Delete block "${block.name}"? The cards stay in the deck.`) && act(api.deleteBlock(slug, block.name))}>Delete</button>
              )}
            </div>
          </>
        )}
      </div>
      <BlockCards
        names={block.cards}
        deck={deck}
        view={view}
        scale={scale}
        overlap={overlap}
        block={block.name}
        onMenu={onMenu}
        cardPane={cardPane}
        onRemove={(n) => act(api.editBlock(slug, { name: block.name, remove: [n] }))}
        extra={
        <form
          className="add-to-block"
          onSubmit={(e) => {
            e.preventDefault();
            if (adding.trim()) act(api.editBlock(slug, { name: block.name, add: [adding.trim()] })).then(() => setAdding(""));
          }}
        >
          <input list={listId} value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="+ add card" />
          <datalist id={listId}>
            {deckCards.filter((c) => !block.cards.includes(c)).map((c) => <option key={c} value={c} />)}
          </datalist>
        </form>
        }
      />
    </section>
  );
}
