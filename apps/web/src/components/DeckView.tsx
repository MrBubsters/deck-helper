import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "../api";
import type { Board, Deck, FormatInfo } from "../types";
import { coverImage, money } from "../util";
import type { DragSource } from "../dnd";
import CoverPicker from "./CoverPicker";
import { useToast } from "./Toast";
import CardsTab from "./CardsTab";
import AnalyzeTab from "./AnalyzeTab";
import RecommendTab from "./RecommendTab";
import HistoryTab from "./HistoryTab";
import PublishTab from "./PublishTab";
import AgentPanel from "./AgentPanel";
import { useStoredChoice } from "./viewScale";
import BlocksTab from "./BlocksTab";
import CombosTab from "./CombosTab";
import ScanTab from "./ScanTab";
import Playtest from "./Playtest";
import { agentApi } from "../api";
import { CountRing, Icon, ManaPips, identityGradient } from "../brand";

type Tab = "cards" | "scan" | "blocks" | "combos" | "analyze" | "recommend" | "history" | "publish";
/** Tabs always shown in the bar, in order; the rest slide out after them when "More" is clicked. */
const MAIN_TABS: Tab[] = ["cards", "blocks", "recommend", "analyze", "combos"];
const MORE_TABS: Tab[] = ["scan", "history", "publish"];
const tabLabel = (t: Tab) => t[0].toUpperCase() + t.slice(1);

/**
 * The less-used tabs plus the "More" toggle that extends the tab bar with them (remembered per browser). While one of
 * them is open it stays in the bar even when collapsed.
 */
function MoreTabs({ tab, onPick }: { tab: Tab; onPick: (t: Tab) => void }) {
  const [state, setState] = useStoredChoice("dh.moreTabs", "closed", ["open", "closed"]);
  const open = state === "open";
  const shown = open ? MORE_TABS : MORE_TABS.filter((t) => t === tab);
  return (
    <>
      {shown.map((t) => (
        <button key={t} className={`tab tab-extra ${tab === t ? "active" : ""}`} onClick={() => onPick(t)}>
          <Icon name={t} size={15} />
          {tabLabel(t)}
        </button>
      ))}
      <button className={`tab tab-more ${open ? "open" : ""}`} onClick={() => setState(open ? "closed" : "open")} aria-expanded={open}
        title={open ? "Hide Scan, History and Publish" : "Show Scan, History and Publish"}>
        {!open && <Icon name="more" size={15} />}
        {open ? "Less" : "More"}
        <Icon name="chevron" size={13} />
      </button>
    </>
  );
}

export interface DeckOps {
  add: (names: string[], board: Board, reason?: string) => Promise<void>;
  remove: (names: string[], board: Board, reason?: string) => Promise<void>;
  move: (names: string[], src: Board, dst: Board, reason?: string) => Promise<void>;
  setQty: (name: string, qty: number, board: Board, reason?: string) => Promise<void>;
  setCommanders: (names: string[]) => Promise<void>;
  setCover: (cover: { card?: string; url?: string } | null) => Promise<void>;
  refresh: () => Promise<void>;
  /** The deck was renamed and now lives at `slug`. */
  renamed: (slug: string) => void;
  /**
   * Put a dropped card in a block. Cards from search or another page are added to the mainboard first (unless already
   * there); maybe/sideboard cards move to the mainboard. `fromBlock` (a Shift-drop) also takes it out of that block.
   */
  toBlock: (block: string, name: string, from: DragSource | "external", fromBlock?: string) => Promise<void>;
  /** Tag a card in the deck with a block (creating the block if it is new), or untag it. */
  setBlock: (block: string, name: string, on: boolean) => Promise<void>;
}

export default function DeckView({ slug, onChanged, onDeleted, onOpen, onRenamed }: {
  slug: string;
  onChanged: () => void;
  onDeleted: () => void;
  onOpen: (slug: string) => void;
  /** The deck moved to a new slug (renamed): show it there without remounting, so an open agent chat survives. */
  onRenamed: (slug: string) => void;
}) {
  const [deck, setDeck] = useState<Deck | null>(null);
  const [tab, setTab] = useState<Tab>("cards");
  const [coverOpen, setCoverOpen] = useState(false);
  const [formats, setFormats] = useState<FormatInfo[]>([]);
  useEffect(() => { api.formats().then(setFormats).catch(() => setFormats([])); }, []);
  const [cardFocus, setCardFocus] = useState<{ name: string; board: "commanders"; n: number } | null>(null);
  const [editingNotes, setEditingNotes] = useState(false);
  const [playtest, setPlaytest] = useState(false);
  const [notesDraft, setNotesDraft] = useState("");
  const [nameDraft, setNameDraft] = useState<string | null>(null); // non-null while the title is being edited
  const [showAgent, setShowAgent] = useState(() => localStorage.getItem("dh.agent") === "1");
  useEffect(() => { try { localStorage.setItem("dh.agent", showAgent ? "1" : "0"); } catch { /* ignore */ } }, [showAgent]);
  const [agentRequest, setAgentRequest] = useState<{ text: string; nonce: number } | null>(null);
  const [agentAvailable, setAgentAvailable] = useState(false);
  useEffect(() => { agentApi.status().then((s) => setAgentAvailable(s.available)).catch(() => setAgentAvailable(false)); }, []);
  const askAgent = (text: string) => { setShowAgent(true); setAgentRequest({ text, nonce: Date.now() }); };
  const toast = useToast();

  const refresh = useCallback(async () => {
    try {
      const d = await api.getDeck(slug);
      setDeck(d);
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [slug, onChanged, toast]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Another site sharing the deck database (prod/dev), the CLI or the agent may have changed this deck while the tab
  // was in the background: re-read it when the tab comes back, and only re-render if something actually changed.
  useEffect(() => {
    const same = (a: Deck, b: Deck) => JSON.stringify({ ...a, cards: undefined }) === JSON.stringify({ ...b, cards: undefined });
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      api.getDeck(slug).then((d) => setDeck((prev) => (prev && same(prev, d) ? prev : d))).catch(() => { /* offline: keep what we have */ });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [slug]);

  const run = async (p: Promise<{ not_found?: string[]; not_in_board?: string[] }>) => {
    try {
      const r = await p;
      if (r.not_found?.length) toast.error(`Not found on Scryfall: ${r.not_found.join(", ")}`);
      if (r.not_in_board?.length) toast.error(`Not in that board: ${r.not_in_board.join(", ")}`);
      await refresh();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        toast.error("This deck was just changed elsewhere, so the edit wasn't saved. It's reloaded now: try again.");
        await refresh();
      } else toast.error((e as Error).message);
    }
  };

  const ops: DeckOps = {
    add: (names, board, reason = "added in web editor") => run(api.addCards(slug, names, board, reason)),
    remove: (names, board, reason = "removed in web editor") => run(api.removeCards(slug, names, board, reason)),
    move: (names, src, dst, reason = "moved in web editor") => run(api.moveCards(slug, names, src, dst, reason)),
    setQty: (name, qty, board, reason = "quantity changed in web editor") => run(api.setQty(slug, name, qty, board, reason)),
    setCommanders: (names) => run(api.patchDeck(slug, { commanders: names }) as Promise<object>),
    setCover: (cover) => run(api.setCover(slug, cover) as Promise<object>),
    refresh,
    renamed: onRenamed,
    setBlock: (block, name, on) => run(api.editBlock(slug, on ? { name: block, add: [name] } : { name: block, remove: [name] }) as Promise<object>),
    toBlock: async (block, name, from, fromBlock) => {
      if (!deck) return;
      const same = (k: string) => k.toLowerCase() === name.toLowerCase();
      try {
        // Already in the deck (main or commander): just tag it, never add a second copy.
        let card = [...deck.commanders, ...Object.keys(deck.boards.mainboard)].find(same);
        if (!card && (from === "maybeboard" || from === "sideboard")) {
          await api.moveCards(slug, [name], from, "mainboard", `moved into block "${block}" by drag and drop`);
          card = name;
        } else if (!card) {
          const r = await api.addCards(slug, [name], "mainboard", `added to block "${block}" by drag and drop`);
          if (!r.added?.length) return void toast.error(`Not found on Scryfall: ${name}`);
          card = r.added[0];
        }
        await api.editBlock(slug, { name: block, add: [card] });
        if (fromBlock && fromBlock !== block) await api.editBlock(slug, { name: fromBlock, remove: [card] });
        await refresh();
      } catch (e) {
        toast.error((e as Error).message);
        await refresh();
      }
    },
  };

  if (!deck) return <div className="pad muted">Loading…</div>;

  const fmt = deck.format_rules;
  const size = fmt.size.min;
  const legalSize = fmt.size.exact ? deck.card_count === size : deck.card_count >= size;
  const commanderCards = deck.commanders.map((c) => deck.cards?.[c]);
  // Cover: a linked/uploaded image, a chosen card's art, else the commander's (or the most-played nonland card's) art.
  const defaultArt = commanderCards[0]?.images?.art_crop
    || Object.entries(deck.boards.mainboard).filter(([n]) => !(deck.cards?.[n]?.type_line || "").includes("Land")).sort((a, b) => b[1] - a[1]).map(([n]) => deck.cards?.[n]?.images?.art_crop).find(Boolean);
  const banner = coverImage(deck, deck.cover && "card" in deck.cover ? deck.cards?.[deck.cover.card]?.images?.art_crop || defaultArt : defaultArt);
  const price =
    Object.entries(deck.boards.mainboard).reduce((s, [n, q]) => s + (deck.cards?.[n]?.usd || 0) * q, 0) +
    commanderCards.reduce((s, c) => s + (c?.usd || 0), 0);
  // Commander formats: the commanders' identity. Others: every color in the main deck (colorless only if none).
  const ciSet = new Set((fmt.commander ? deck.commanders : [...deck.commanders, ...Object.keys(deck.boards.mainboard)]).flatMap((n) => deck.cards?.[n]?.color_identity || []));
  const ci = [..."WUBRG"].filter((x) => ciSet.has(x)).join("");

  const changeFormat = async (next: string) => {
    if (next === deck.format) return;
    const nextRules = formats.find((f) => f.id === next);
    if (nextRules && !nextRules.commander && deck.commanders.length && !confirm(`${nextRules.label} has no commander. Move ${deck.commanders.join(" and ")} into the main deck?`)) return;
    await run(api.patchDeck(slug, { format: next }) as Promise<object>);
  };

  const saveName = async () => {
    const name = nameDraft?.trim();
    setNameDraft(null);
    if (!name || name === deck.name) return;
    try {
      const r = (await api.patchDeck(slug, { name })) as { slug?: string };
      if (r.slug && r.slug !== slug) onRenamed(r.slug); // the deck moved: reload it at its new slug
      else await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const saveNotes = async () => {
    try {
      await api.patchDeck(slug, { notes: notesDraft });
      setEditingNotes(false);
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const duplicate = async () => {
    const name = prompt("Name for the copy:", `${deck.name} (copy)`);
    if (name === null || !name.trim()) return;
    try {
      const r = await api.duplicateDeck(slug, name.trim());
      toast.info(`Duplicated as "${r.name}"`);
      onOpen(r.slug);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const del = async () => {
    if (!confirm(`Delete "${deck.name}" from the local store? This cannot be undone.`)) return;
    try {
      await api.deleteDeck(slug);
      onDeleted();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  return (
    <div className="deck">
      <header className="deck-header">
        {banner && <div className="deck-header-clip"><div className="deck-header-art" style={{ backgroundImage: `url("${banner.replace(/"/g, "%22")}")` }} /></div>}
        <div className="cover-anchor">
          <button className="btn small ghost cover-btn" onClick={() => setCoverOpen((v) => !v)} title="Change the deck's cover art">
            <Icon name="cards" size={14} /> Cover
          </button>
          {coverOpen && <CoverPicker deck={deck} onChanged={refresh} onClose={() => setCoverOpen(false)} />}
        </div>
        <div className={`deck-header-inner ${commanderCards.length ? "has-cmdr" : ""}`}>
          {commanderCards.length > 0 && (
            <div className="deck-commanders">
              {deck.commanders.map((name, i) => {
                const img = commanderCards[i]?.images?.normal || commanderCards[i]?.images?.small;
                return (
                  <button
                    key={name}
                    className="commander-card"
                    title={`${name} (click for details)`}
                    onClick={() => { setTab("cards"); setCardFocus({ name, board: "commanders", n: Date.now() }); }}
                  >
                    {img ? <img src={img} alt={name} draggable={false} /> : <span>{name}</span>}
                  </button>
                );
              })}
            </div>
          )}
          <div className="deck-title">
            <div className="eyebrow">
              <select className="format-select" value={deck.format} onChange={(e) => changeFormat(e.target.value)} title="Deck format">
                {(formats.some((f) => f.id === deck.format) ? formats : [{ id: deck.format, label: fmt.label }, ...formats]).map((f) => (
                  <option key={f.id} value={f.id}>{f.label}</option>
                ))}
              </select>{" "}
              deck
            </div>
            {nameDraft !== null ? (
              <input
                className="deck-name-input"
                autoFocus
                aria-label="Deck name"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onFocus={(e) => e.target.select()}
                onBlur={saveName}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  else if (e.key === "Escape") setNameDraft(null);
                }}
              />
            ) : (
              <h1>
                <button className="deck-name" onClick={() => setNameDraft(deck.name)} title="Click to rename">
                  {deck.name}
                </button>
              </h1>
            )}
            <div className="deck-meta">
              {fmt.commander && <span className="commanders">{deck.commanders.join(" / ") || "No commander set"}</span>}
              <ManaPips colors={ci} size={20} />
            </div>
            <div className="deck-stats">
              <span className="stat">
                <CountRing count={deck.card_count} target={size || deck.card_count || 1} exact={!!fmt.size.exact} size={44} />
                <span>
                  <b className={legalSize ? "ok" : "warn"}>
                    {legalSize ? "Legal size" : deck.card_count > size ? `${deck.card_count - size} over` : `${size - deck.card_count} to go`}
                  </b>
                  <small>{fmt.size.exact ? `${deck.card_count} of ${size} cards` : `${deck.card_count} cards${size ? ` (min ${size})` : ""}`}</small>
                </span>
              </span>
              <span className="stat">
                <b>{money(price)}</b>
                <small>est. price</small>
              </span>
              <span className="stat">
                <b>{(deck.blocks || []).filter((b) => !b.suggested).length}</b>
                <small>blocks</small>
              </span>
              {Object.entries(deck.sources).map(([k, v]) => (
                <a key={k} href={v} target="_blank" rel="noreferrer" className="source-link">
                  {k} ↗
                </a>
              ))}
            </div>
          </div>
          <div className="deck-notes" onDoubleClick={() => { setNotesDraft(deck.notes); setEditingNotes(true); }}>
            <div className="eyebrow">The plan</div>
            {editingNotes ? (
              <>
                <textarea autoFocus rows={4} value={notesDraft} onChange={(e) => setNotesDraft(e.target.value)} />
                <div className="row gap">
                  <button className="btn small primary" onClick={saveNotes}>Save</button>
                  <button className="btn small" onClick={() => setEditingNotes(false)}>Cancel</button>
                </div>
              </>
            ) : (
              <>
                <div className="notes-text">{deck.notes || <span className="muted">No plan written yet. Double-click to add the deck's plan.</span>}</div>
                <button className="btn small ghost" onClick={() => { setNotesDraft(deck.notes); setEditingNotes(true); }}>Edit plan</button>
              </>
            )}
          </div>
        </div>
        <div className="deck-header-rule" style={{ background: identityGradient(ci) }} />
      </header>

      <div className="tabs deck-tabs">
        {MAIN_TABS.map((t) => (
          <button key={t} className={`tab ${tab === t ? "active" : ""}`} onClick={() => setTab(t)}>
            <Icon name={t} size={15} />
            {tabLabel(t)}
          </button>
        ))}
        <MoreTabs tab={tab} onPick={setTab} />
        <span className="spacer" />
        <button className="btn small" onClick={() => setPlaytest(true)} title="Shuffle up and goldfish this deck">
          <Icon name="play" size={15} /> Playtest
        </button>
        <button className={`btn small agent-toggle ${showAgent ? "on" : ""}`} onClick={() => setShowAgent((v) => !v)}>
          <Icon name="agent" size={15} /> Agent
        </button>
        <button className="btn small ghost icon-only" onClick={duplicate} title="Duplicate deck" aria-label="Duplicate deck">
          <Icon name="copy" size={15} />
        </button>
        <button className="btn small danger ghost icon-only" onClick={del} title="Delete deck" aria-label="Delete deck">
          <Icon name="trash" size={15} />
        </button>
      </div>

      <div className={`deck-body ${showAgent ? "with-agent" : ""}`}>
        <div className="deck-content">
          {tab === "cards" && <CardsTab deck={deck} ops={ops} focus={cardFocus} />}
          {tab === "scan" && <ScanTab deck={deck} ops={ops} agentAvailable={agentAvailable} />}
          {tab === "blocks" && <BlocksTab deck={deck} ops={ops} agentAvailable={agentAvailable} onAskAgent={askAgent} />}
          {tab === "combos" && <CombosTab deck={deck} ops={ops} />}
          {tab === "analyze" && <AnalyzeTab deck={deck} ops={ops} />}
          {tab === "recommend" && <RecommendTab deck={deck} ops={ops} />}
          {tab === "history" && <HistoryTab deck={deck} />}
          {tab === "publish" && <PublishTab deck={deck} onChanged={refresh} />}
        </div>
        {showAgent && <AgentPanel deck={deck} ops={ops} request={agentRequest} onClose={() => setShowAgent(false)} />}
      </div>
      {playtest && <Playtest deck={deck} onClose={() => setPlaytest(false)} />}
    </div>
  );
}
