import { useCallback, useEffect, useRef, useState } from "react";
import { api, watchAccount } from "./api";
import type { DeckSummary } from "./types";
import DeckView from "./components/DeckView";
import NewDeckDialog from "./components/NewDeckDialog";
import { ToastProvider, useToast } from "./components/Toast";
import { CountRing, Icon, ManaPips, Mark, Wordmark, identityGradient } from "./brand";
import { ago, coverImage } from "./util";

function useHashSlug(): [string | null, (s: string | null) => void] {
  const read = () => {
    const m = location.hash.match(/^#\/deck\/(.+)$/);
    return m ? decodeURIComponent(m[1]) : null;
  };
  const [slug, setSlugState] = useState<string | null>(read);
  useEffect(() => {
    const on = () => setSlugState(read());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const setSlug = (s: string | null) => {
    location.hash = s ? `#/deck/${encodeURIComponent(s)}` : "";
  };
  return [slug, setSlug];
}

function DeckThumb({ d, size = 40 }: { d: DeckSummary; size?: number }) {
  return (
    <span className="deck-thumb" style={{ width: size, height: size }}>
      {coverImage(d, d.commander_art) ? <img src={coverImage(d, d.commander_art)!} alt="" loading="lazy" /> : <Mark size={size * 0.7} />}
    </span>
  );
}

function Welcome({ decks, onNew }: { decks: DeckSummary[]; onNew: () => void }) {
  const recent = [...decks].sort((a, b) => (b.updated || "").localeCompare(a.updated || "")).slice(0, 6);
  return (
    <div className="welcome">
      <section className="hero">
        <Mark size={64} />
        <h1>
          Every card has a <em>job</em>.
        </h1>
        <p>
          Build Commander decks around the cards themselves: art first, EDHREC synergy and Scryfall data behind every
          suggestion, blocks that show what each card is for, and an agent that works on the same list you do.
        </p>
        <div className="row gap hero-actions">
          <button className="btn primary lg" onClick={onNew}>
            <Icon name="plus" /> New or imported deck
          </button>
        </div>
      </section>

      {recent.length > 0 && (
        <section className="shelf">
          <h2 className="eyebrow">Your decks</h2>
          <div className="shelf-grid">
            {recent.map((d) => (
              <a key={d.slug} className="shelf-card" href={`#/deck/${encodeURIComponent(d.slug)}`}>
                <span className="shelf-art" style={coverImage(d, d.commander_art) ? { backgroundImage: `url("${coverImage(d, d.commander_art)!.replace(/"/g, "%22")}")` } : undefined} />
                <span className="shelf-rule" style={{ background: identityGradient(d.color_identity || "") }} />
                <span className="shelf-body">
                  <span className="shelf-name">{d.name}</span>
                  <span className="shelf-sub">{d.commanders.join(" / ") || (d.format === "commander" ? "No commander yet" : d.format_label)}</span>
                  <span className="row gap shelf-meta">
                    <ManaPips colors={d.color_identity || ""} size={12} />
                    <span className={(d.deck_size.exact ? d.cards === d.deck_size.min : d.cards >= d.deck_size.min) ? "ok" : "warn"}>{d.cards}{d.deck_size.min ? `/${d.deck_size.min}` : ""}</span>
                    {d.updated && <span className="muted">· {ago(d.updated)}</span>}
                  </span>
                </span>
              </a>
            ))}
          </div>
        </section>
      )}

      <section className="pillars">
        <div className="pillar">
          <Icon name="cards" size={20} />
          <h3>Card art first</h3>
          <p>See the deck the way you'd sleeve it. Click any card for its full text, price and blocks.</p>
        </div>
        <div className="pillar">
          <Icon name="blocks" size={20} />
          <h3>Blocks, not piles</h3>
          <p>Group cards by the job they do. Untagged cards show up as cut candidates.</p>
        </div>
        <div className="pillar">
          <Icon name="agent" size={20} />
          <h3>An agent at the table</h3>
          <p>Ask for upgrades, cuts or new blocks. Every change it makes is logged with a reason.</p>
        </div>
      </section>
    </div>
  );
}

function Shell() {
  const [decks, setDecks] = useState<DeckSummary[]>([]);
  const [slug, setSlug] = useHashSlug();
  // React key per open deck. A rename changes the slug but not the key, so the deck view isn't remounted.
  const viewKeys = useRef(new Map<string, string>());
  const viewKey = slug ? viewKeys.current.get(slug) ?? slug : null;
  const [showNew, setShowNew] = useState(false);
  const [navOpen, setNavOpen] = useState(false); // phone layout: deck list collapsed by default
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("dh.sidebarCollapsed") === "1"; } catch { return false; }
  }); // desktop/tablet layout: hide the whole sidebar to give the cards the full width
  const toggleCollapsed = () =>
    setCollapsed((v) => {
      try { localStorage.setItem("dh.sidebarCollapsed", v ? "0" : "1"); } catch { /* storage unavailable */ }
      return !v;
    });
  const toast = useToast();

  const reload = useCallback(() => {
    api.listDecks().then(setDecks).catch((e) => toast.error(String(e.message)));
  }, [toast]);
  useEffect(reload, [reload]);
  // the signed-in account on a hosted server; null when running locally without accounts
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => { api.session().then((s) => setAccount(s.auth ? (s.user?.email ?? "") : null)).catch(() => {}); }, []);
  useEffect(watchAccount, []); // a tab shown again after someone else logged in on this browser reloads as them
  useEffect(() => { setShowNew(false); setNavOpen(false); }, [slug]); // navigating closes the dialog and the phone menu

  return (
    <div className={`shell ${collapsed ? "side-collapsed" : ""}`}>
      {collapsed && (
        <button className="btn small side-reopen" onClick={toggleCollapsed} aria-label="Show sidebar" title="Show sidebar">
          ☰
        </button>
      )}
      <aside className={`sidebar ${navOpen ? "nav-open" : ""}`}>
        <div className="sidebar-top">
          <a className="brand" href="#/">
            <Wordmark />
          </a>
          <button className="btn small nav-toggle" onClick={() => setNavOpen((v) => !v)} aria-expanded={navOpen}>
            Decks <span className="nav-count">{decks.length}</span> {navOpen ? "▴" : "▾"}
          </button>
          <button className="btn small side-collapse" onClick={toggleCollapsed} aria-label="Hide sidebar" title="Hide sidebar">
            «
          </button>
        </div>
        <button className="btn primary wide side-new" onClick={() => setShowNew(true)}>
          <Icon name="plus" /> New / Import
        </button>
        <div className="eyebrow side-label">Decks</div>
        <nav className="deck-list">
          {decks.length === 0 && <div className="muted small pad">No decks yet. Create or import one.</div>}
          {decks.map((d) => (
            <a key={d.slug} className={`deck-item ${d.slug === slug ? "active" : ""}`} href={`#/deck/${encodeURIComponent(d.slug)}`}>
              <span className="deck-edge" style={{ background: identityGradient(d.color_identity || "", 180) }} />
              <DeckThumb d={d} />
              <span className="deck-item-text">
                <span className="deck-item-name">{d.name}</span>
                <span className="deck-item-sub">
                  <ManaPips colors={d.color_identity || ""} size={10} />
                  {d.commanders.join(" / ") || (d.format === "commander" ? "no commander" : d.format_label)}
                </span>
              </span>
              <CountRing count={d.cards} target={d.deck_size.min || d.cards || 1} exact={!!d.deck_size.exact} size={30} />
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          Card data from Scryfall · synergy from EDHREC. Decks live {account === null ? "on this computer" : "on this server, in your account"};
          Moxfield and Archidekt are import sources and publish targets.
          {account !== null && (
            <form method="post" action="/logout" className="logout-form">
              {account && <span className="account" title={account}>{account}</span>}
              <button type="submit" className="btn small">Log out</button>
            </form>
          )}
        </div>
      </aside>
      <main className="main">
        {slug ? (
          <DeckView
            key={viewKey}
            slug={slug}
            onChanged={reload}
            onDeleted={() => { setSlug(null); reload(); }}
            onOpen={(s) => { setSlug(s); reload(); }}
            onRenamed={(s) => { viewKeys.current.set(s, viewKey ?? slug); setSlug(s); reload(); }}
          />
        ) : (
          <Welcome decks={decks} onNew={() => setShowNew(true)} />
        )}
      </main>
      {showNew && (
        <NewDeckDialog
          onClose={() => setShowNew(false)}
          onCreated={(s) => {
            setShowNew(false);
            reload();
            setSlug(s);
          }}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}
