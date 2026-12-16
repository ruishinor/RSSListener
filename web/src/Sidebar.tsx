import { useMemo, useState } from "react";
import type { Counts, Me, Rule, Subscription } from "./api";
import type { Route, View } from "./App";

const KIND_GLYPH: Record<string, string> = { feed: "◉", webpage: "▤", bluesky: "☁", email: "✉", upload: "⬆", saved: "★", push: "⇣" };

interface Props {
  route: Route;
  subs: Subscription[];
  counts: Counts;
  rules: Rule[];
  me: Me;
  onNavigate: (patch: Partial<Route>) => void;
  onSignOut: () => void;
}

export function Sidebar({ route, subs, counts, rules, me, onNavigate, onSignOut }: Props) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => JSON.parse(localStorage.getItem("rsslistener-collapsed") ?? "{}"));
  const toggle = (f: string) => {
    const next = { ...collapsed, [f]: !collapsed[f] };
    setCollapsed(next);
    localStorage.setItem("rsslistener-collapsed", JSON.stringify(next));
  };

  const { folders, loose } = useMemo(() => {
    const folders = new Map<string, Subscription[]>();
    const loose: Subscription[] = [];
    for (const s of subs) {
      if (s.folder) folders.set(s.folder, [...(folders.get(s.folder) ?? []), s]);
      else loose.push(s);
    }
    return { folders: [...folders.entries()].sort((a, b) => a[0].localeCompare(b[0])), loose };
  }, [subs]);

  const active = (stream: string) => route.view === "" && !route.q && route.stream === stream;
  const view = (v: View) => route.view === v;
  const tags = Object.entries(counts.tags);
  const monitors = rules.filter((r) => r.kind === "monitor");
  const filters = rules.filter((r) => r.kind === "filter");

  return (
    <nav className="sidebar" aria-label="Streams">
      <ul>
        <NavRow stream="all" label="All articles" glyph="≡" count={counts.total} active={active("all")} onNavigate={onNavigate} />
        <NavRow stream="starred" label="Starred" glyph="★" count={counts.starred} active={active("starred")} onNavigate={onNavigate} />
        <NavRow stream="kind:podcast" label="Podcasts" glyph="♪" active={active("kind:podcast")} onNavigate={onNavigate} />
        <NavRow stream="kind:video" label="Videos" glyph="▶" active={active("kind:video")} onNavigate={onNavigate} />
      </ul>

      {monitors.length > 0 && (
        <Section title="Alerts">
          {monitors.map((r) => (
            <NavRow key={r.id} stream={`rule:${r.id}`} label={r.name} glyph="◎" count={counts.rules[r.id]} title={r.query} active={active(`rule:${r.id}`)} onNavigate={onNavigate} />
          ))}
        </Section>
      )}
      {filters.length > 0 && (
        <Section title="Rules">
          {filters.map((r) => (
            <NavRow key={r.id} stream={`rule:${r.id}`} label={r.name} glyph="⚑" count={counts.rules[r.id]} title={r.query} active={active(`rule:${r.id}`)} onNavigate={onNavigate} />
          ))}
        </Section>
      )}
      {tags.length > 0 && (
        <Section title="Tags">
          {tags.map(([t, n]) => (
            <NavRow key={t} stream={`tag:${t}`} label={t} glyph="#" count={n} active={active(`tag:${t}`)} onNavigate={onNavigate} />
          ))}
        </Section>
      )}

      <Section title="Subscriptions">
        {folders.map(([folder, list]) => {
          const n = list.reduce((s, x) => s + (counts.sources[x.sourceId] ?? 0), 0);
          const open = !collapsed[folder];
          return (
            <li key={folder} className="folder">
              <div className={`nav-row ${active(`folder:${folder}`) ? "active" : ""}`}>
                <button className="caret" aria-label={open ? "Collapse" : "Expand"} aria-expanded={open} onClick={() => toggle(folder)}>
                  {open ? "▾" : "▸"}
                </button>
                <button className="label-btn" onClick={() => onNavigate({ stream: `folder:${folder}` })}>
                  <span className="label">{folder}</span>
                  {!!n && <span className="count">{n}</span>}
                </button>
              </div>
              {open && (
                <ul>
                  {list.map((s) => (
                    <FeedRow key={s.id} s={s} count={counts.sources[s.sourceId]} active={active(`feed:${s.sourceId}`)} onNavigate={onNavigate} />
                  ))}
                </ul>
              )}
            </li>
          );
        })}
        {loose.map((s) => (
          <FeedRow key={s.id} s={s} count={counts.sources[s.sourceId]} active={active(`feed:${s.sourceId}`)} onNavigate={onNavigate} />
        ))}
        {!subs.length && <li className="muted small pad">No subscriptions yet. Use “+ Add”.</li>}
      </Section>

      <ul className="sidebar-footer">
        <li>
          <button className={`nav-row ${view("rules") ? "active" : ""}`} onClick={() => onNavigate({ view: "rules" })}>
            <span className="glyph">⚙</span>
            <span className="label">Rules &amp; alerts</span>
          </button>
        </li>
        <li>
          <button className={`nav-row ${view("sources") ? "active" : ""}`} onClick={() => onNavigate({ view: "sources" })}>
            <span className="glyph">♥</span>
            <span className="label">Manage subscriptions</span>
            {subs.some((s) => s.health.status === "error" || s.health.status === "dead") && <span className="warn">!</span>}
          </button>
        </li>
        <li>
          <button className={`nav-row ${view("help") ? "active" : ""}`} onClick={() => onNavigate({ view: "help" })}>
            <span className="glyph">?</span>
            <span className="label">Help &amp; FAQ</span>
          </button>
        </li>
        <li>
          <button className={`nav-row ${view("settings") ? "active" : ""}`} onClick={() => onNavigate({ view: "settings", tab: "general" })}>
            <span className="glyph">☰</span>
            <span className="label">Settings</span>
          </button>
        </li>
        <li className="muted small pad">
          {me.email} ·{" "}
          <button className="link" onClick={onSignOut}>
            Sign out
          </button>
        </li>
      </ul>
    </nav>
  );
}

interface RowProps {
  stream: string;
  label: string;
  count?: number;
  glyph?: string;
  icon?: string | null;
  warn?: string;
  title?: string;
}

function NavRow({ stream, label, count, glyph, icon, warn, title, active, onNavigate }: RowProps & { active: boolean; onNavigate: (p: Partial<Route>) => void }) {
  return (
    <li>
      <button className={`nav-row ${active ? "active" : ""}`} onClick={() => onNavigate({ stream })} title={title ?? label}>
        {icon ? <img className="favicon" src={icon} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <span className="glyph">{glyph ?? "•"}</span>}
        <span className="label">{label}</span>
        {warn && (
          <span className="warn" title={warn}>
            !
          </span>
        )}
        {!!count && <span className="count">{count > 999 ? "999+" : count}</span>}
      </button>
    </li>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <h4 className="nav-heading">{title}</h4>
      <ul>{children}</ul>
    </>
  );
}

function FeedRow({ s, count, active, onNavigate }: { s: Subscription; count?: number; active: boolean; onNavigate: (p: Partial<Route>) => void }) {
  const h = s.health;
  const warn = h.status === "error" || h.status === "dead" || h.status === "blocked" ? `${h.status}: ${h.lastError ?? ""}` : undefined;
  return <NavRow stream={`feed:${s.sourceId}`} label={s.title} count={count} icon={s.iconUrl} glyph={KIND_GLYPH[s.kind]} warn={warn} title={s.url} active={active} onNavigate={onNavigate} />;
}
