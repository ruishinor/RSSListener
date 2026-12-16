import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  ApiError,
  clearLocalData,
  flushOutbox,
  isOfflineError,
  mutate,
  outboxSize,
  streamLabel,
  type Counts,
  type ItemSummary,
  type Me,
  type Rule,
  type Subscription,
} from "./api";
import { AddDialog } from "./AddDialog";
import { ItemList } from "./ItemList";
import { ExportDialog } from "./Export";
import { Login } from "./Login";
import { Reader, type ReaderHandle } from "./Reader";
import { RuleEditor, RulesView } from "./Rules";
import { SettingsView } from "./Settings";
import { completeShare } from "./share";
import { Sidebar } from "./Sidebar";
import { SourcesView } from "./Sources";
import { SearchHelp } from "./InfoTip";
import { toast, toastError, Toasts } from "./toast";

export type View = "" | "rules" | "sources" | "settings";
export interface Route {
  stream: string;
  q: string;
  item: number | null;
  view: View;
  tab: string;
}

function readRoute(): Route {
  const p = new URLSearchParams(location.search);
  return { stream: p.get("stream") || "all", q: p.get("q") || "", item: Number(p.get("item")) || null, view: (p.get("view") as View) || "", tab: p.get("tab") || "" };
}

function routeUrl(r: Route): string {
  const p = new URLSearchParams();
  if (r.view) p.set("view", r.view);
  if (r.tab) p.set("tab", r.tab);
  if (r.stream !== "all") p.set("stream", r.stream);
  if (r.q) p.set("q", r.q);
  if (r.item) p.set("item", String(r.item));
  const s = p.toString();
  return s ? `/?${s}` : "/";
}

function useTheme(theme?: string) {
  useEffect(() => {
    if (!theme) return;
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("reader-theme", theme);
  }, [theme]);
}

export function App() {
  const [me, setMe] = useState<Me | null | undefined>();
  const [bootError, setBootError] = useState<string | null>(null);
  const loadMe = useCallback(async () => {
    try {
      setMe(await api<Me>("/api/me"));
      setBootError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setMe(null);
        setBootError(null);
      } else setBootError(isOfflineError(e) ? "You're offline, and Reader hasn't been opened on this device before." : String((e as Error).message));
    }
  }, []);
  useEffect(() => void loadMe(), [loadMe]);
  useTheme(me?.settings.theme);

  if (bootError)
    return (
      <div className="splash">
        <p>{bootError}</p>
        <button onClick={loadMe}>Try again</button>
      </div>
    );
  if (me === undefined)
    return (
      <div className="splash">
        <div className="spinner" aria-label="Loading" />
      </div>
    );
  if (me === null) return <Login onDone={loadMe} />;
  return (
    <>
      <Shell me={me} setMe={setMe} />
      <Toasts />
    </>
  );
}

const PAGE = 50;

function Shell({ me, setMe }: { me: Me; setMe: (m: Me | null) => void }) {
  const [route, setRouteState] = useState<Route>(readRoute);
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [counts, setCounts] = useState<Counts>({ total: 0, starred: 0, sources: {}, tags: {}, rules: {} });
  const [rules, setRules] = useState<Rule[]>([]);
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(() => localStorage.getItem("reader-unread-only") === "1");
  const [selected, setSelected] = useState<number | null>(route.item);
  const [navOpen, setNavOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [addOpen, setAddOpen] = useState<string | null>(() => {
    const a = new URLSearchParams(location.search).get("add");
    return a === null ? null : a === "1" ? "" : a.replace(/^web\+feed:/i, "");
  });
  const [ruleDraft, setRuleDraft] = useState<Partial<Rule> | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [pending, setPending] = useState(outboxSize());
  const [help, setHelp] = useState(false);
  const readerRef = useRef<ReaderHandle | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const reqId = useRef(0);

  const go = useCallback((patch: Partial<Route>, opts: { replace?: boolean } = {}) => {
    setRouteState((prev) => {
      const next = { ...prev, ...patch };
      const url = routeUrl(next);
      if (url !== location.pathname + location.search) (opts.replace ? history.replaceState : history.pushState).call(history, null, "", url);
      return next;
    });
  }, []);

  useEffect(() => {
    const onPop = () => {
      const r = readRoute();
      setRouteState(r);
      setSelected(r.item);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // ─── data ────────────────────────────────────────────────────────────────
  const refreshMeta = useCallback(async () => {
    try {
      const [s, c, r] = await Promise.all([api<Subscription[]>("/api/subscriptions"), api<Counts>("/api/counts"), api<Rule[]>("/api/rules")]);
      setSubs(s);
      setCounts(c);
      setRules(r);
    } catch (e) {
      if (!isOfflineError(e)) toastError(e);
    }
  }, []);

  const countsTimer = useRef<number | undefined>(undefined);
  const refreshCountsSoon = useCallback(() => {
    clearTimeout(countsTimer.current);
    countsTimer.current = window.setTimeout(() => {
      api<Counts>("/api/counts")
        .then(setCounts)
        .catch(() => {});
    }, 1500);
  }, []);

  const loadItems = useCallback(
    async (reset: boolean) => {
      const id = ++reqId.current;
      setLoading(true);
      setListError(null);
      const p = new URLSearchParams({ stream: route.stream, limit: String(PAGE) });
      if (route.q) p.set("q", route.q);
      if (unreadOnly) p.set("unread", "1");
      if (!reset && cursor) p.set("cursor", cursor);
      try {
        const r = await api<{ items: ItemSummary[]; cursor?: string }>(`/api/items?${p}`);
        if (id !== reqId.current) return;
        setItems((prev) => (reset ? r.items : [...prev, ...r.items.filter((x) => !prev.some((y) => y.id === x.id))]));
        setCursor(r.cursor);
      } catch (e) {
        if (id !== reqId.current) return;
        if (reset) setItems([]);
        setListError(isOfflineError(e) ? "You're offline, and this list was not saved on this device yet." : (e as Error).message);
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    [route.stream, route.q, unreadOnly, cursor],
  );

  useEffect(() => {
    setCursor(undefined);
    void loadItems(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.stream, route.q, unreadOnly]);

  // A new subscription is fetched in the background: poll until its first fetch lands.
  const [awaiting, setAwaiting] = useState<number | null>(null);
  useEffect(() => {
    if (awaiting === null) return;
    let tries = 0;
    const timer = window.setInterval(async () => {
      tries++;
      const s = await api<Subscription[]>("/api/subscriptions").catch(() => null);
      const sub = s?.find((x) => x.sourceId === awaiting);
      if (s) setSubs(s);
      if ((sub && (sub.health.lastSuccessAt || sub.health.errorCount > 0)) || tries > 30) {
        clearInterval(timer);
        setAwaiting(null);
        void loadItems(true);
        void refreshMeta();
        if (sub?.health.errorCount && !sub.health.lastSuccessAt) toast(`Couldn't fetch ${sub.title}: ${sub.health.lastError ?? "unknown error"}`, { kind: "error" });
      }
    }, 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaiting]);

  useEffect(() => {
    void refreshMeta();
    void completeShare()
      .then((r) => {
        if (!r) return;
        toast(r.message);
        go({ stream: r.stream, q: "", item: null, view: "" }, { replace: true });
        void refreshMeta();
      })
      .catch(toastError);
  }, [refreshMeta, go]);

  // Online/offline, outbox replay, periodic refresh while visible.
  useEffect(() => {
    const sync = async () => {
      setOnline(navigator.onLine);
      if (!navigator.onLine) return;
      const n = await flushOutbox();
      setPending(outboxSize());
      if (n) {
        toast(`Synced ${n} offline change${n === 1 ? "" : "s"}.`);
        refreshCountsSoon();
      }
    };
    void sync();
    const offline = () => setOnline(false);
    window.addEventListener("online", sync);
    window.addEventListener("offline", offline);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && navigator.onLine) {
        void sync();
        api<Counts>("/api/counts")
          .then(setCounts)
          .catch(() => {});
      }
    }, 60_000);
    const vis = () => document.visibilityState === "visible" && void sync();
    document.addEventListener("visibilitychange", vis);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", vis);
      clearInterval(timer);
    };
  }, [refreshCountsSoon]);

  // Keep recently listed articles available offline (skipped on data-saver connections).
  useEffect(() => {
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (!navigator.serviceWorker?.controller || conn?.saveData || localStorage.getItem("reader-offline") === "0") return;
    const ids = items.filter((i) => !i.read).slice(0, 25).map((i) => i.id);
    let cancelled = false;
    const idle = (cb: () => void) => (typeof window.requestIdleCallback === "function" ? window.requestIdleCallback(cb) : setTimeout(cb, 2000));
    idle(async () => {
      for (const id of ids) {
        if (cancelled || !navigator.onLine) return;
        await fetch(`/api/items/${id}`, { headers: { "x-requested-with": "reader" } }).catch(() => {});
      }
    });
    return () => {
      cancelled = true;
    };
  }, [items]);

  // ─── state changes ──────────────────────────────────────────────────────
  const setState = useCallback(
    async (ids: number[], patch: { read?: boolean; starred?: boolean; hidden?: boolean }) => {
      const before = new Map(items.map((i) => [i.id, i]));
      setItems((prev) => prev.map((i) => (ids.includes(i.id) ? { ...i, ...patch } : i)));
      if (patch.read !== undefined) {
        setCounts((c) => {
          const next = { ...c, sources: { ...c.sources } };
          for (const id of ids) {
            const it = before.get(id);
            if (!it || it.read === patch.read || it.hidden) continue;
            const d = patch.read ? -1 : 1;
            next.total = Math.max(0, next.total + d);
            next.sources[it.sourceId] = Math.max(0, (next.sources[it.sourceId] ?? 0) + d);
          }
          return next;
        });
      }
      if (patch.starred !== undefined) setCounts((c) => ({ ...c, starred: Math.max(0, c.starred + (patch.starred ? ids.length : -ids.length)) }));
      try {
        const r = await mutate("/api/items/state", { ids, ...patch });
        if (r === "queued") setPending(outboxSize());
        else refreshCountsSoon();
      } catch (e) {
        toastError(e);
        void loadItems(true);
      }
    },
    [items, refreshCountsSoon, loadItems],
  );

  const open = useCallback(
    (id: number | null, opts: { replace?: boolean } = {}) => {
      setSelected(id);
      go({ item: id }, { replace: opts.replace ?? !!route.item });
      if (id) {
        const it = items.find((i) => i.id === id);
        if (it && !it.read) void setState([id], { read: true });
      }
    },
    [go, items, route.item, setState],
  );

  const move = useCallback(
    (delta: number) => {
      if (!items.length) return;
      const idx = items.findIndex((i) => i.id === selected);
      const next = idx < 0 ? 0 : Math.min(items.length - 1, Math.max(0, idx + delta));
      open(items[next].id, { replace: true });
      if (next >= items.length - 5 && cursor && !loading) void loadItems(false);
    },
    [items, selected, open, cursor, loading, loadItems],
  );

  const markAllRead = useCallback(async () => {
    const label = streamLabel(route.stream, subs, rules);
    if (!confirm(`Mark everything in "${label}"${route.q ? ` matching "${route.q}"` : ""} as read?`)) return;
    const newest = items[0]?.publishedAt;
    try {
      const r = await api<{ changed: number }>("/api/items/mark-all-read", { body: { stream: route.stream, q: route.q || undefined, olderThan: newest ? newest + 1 : undefined } });
      setItems((prev) => prev.map((i) => ({ ...i, read: true })));
      toast(`Marked ${r.changed} as read.`);
      void refreshMeta();
    } catch (e) {
      toastError(e);
    }
  }, [route.stream, route.q, items, subs, rules, refreshMeta]);

  const signOut = useCallback(async () => {
    try {
      await api("/api/auth/logout", { body: {} });
    } finally {
      clearLocalData();
      setMe(null);
      history.replaceState(null, "", "/");
    }
  }, [setMe]);

  // ─── keyboard ───────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, select, [contenteditable=true]") || e.metaKey || e.ctrlKey || e.altKey) {
        if (e.key === "Escape" && t instanceof HTMLInputElement) t.blur();
        return;
      }
      if (addOpen !== null || ruleDraft || exportOpen) return;
      const cur = items.find((i) => i.id === selected);
      const keys: Record<string, () => void> = {
        j: () => move(1),
        ArrowDown: () => move(1),
        k: () => move(-1),
        ArrowUp: () => move(-1),
        o: () => cur && open(cur.id),
        Enter: () => cur && open(cur.id),
        m: () => cur && void setState([cur.id], { read: !cur.read }),
        s: () => cur && void setState([cur.id], { starred: !cur.starred }),
        v: () => cur?.url && window.open(cur.url, "_blank", "noopener,noreferrer"),
        f: () => readerRef.current?.fullText(),
        i: () => readerRef.current?.summarize(),
        r: () => {
          void loadItems(true);
          void refreshMeta();
        },
        "/": () => searchRef.current?.focus(),
        a: () => setAddOpen(""),
        A: () => void markAllRead(),
        "?": () => setHelp((h) => !h),
        Escape: () => (help ? setHelp(false) : route.item ? open(null) : setNavOpen(false)),
      };
      const fn = keys[e.key];
      if (fn) {
        e.preventDefault();
        fn();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, selected, move, open, setState, loadItems, refreshMeta, markAllRead, addOpen, ruleDraft, help, route.item]);

  const title = useMemo(() => streamLabel(route.stream, subs, rules), [route.stream, subs, rules]);
  useEffect(() => {
    document.title = counts.total ? `(${counts.total}) Reader` : "Reader";
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (counts.total) nav.setAppBadge?.(counts.total).catch(() => {});
    else nav.clearAppBadge?.().catch(() => {});
  }, [counts.total]);

  const showReader = route.view === "" && selected !== null;

  return (
    <div className={`app ${navOpen ? "nav-open" : ""} ${showReader ? "reading" : ""}`}>
      <header className="topbar">
        <button className="icon-btn nav-toggle" aria-label="Menu" onClick={() => setNavOpen((o) => !o)}>
          ☰
        </button>
        <a
          className="brand"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            go({ stream: "all", q: "", item: null, view: "" });
            setSelected(null);
          }}
        >
          <img src="/favicon.svg" alt="" width={22} height={22} /> <span>Reader</span>
        </a>
        <form
          className="search"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            const q = new FormData(e.currentTarget).get("q") as string;
            go({ q: q.trim(), item: null, view: "" });
            setSelected(null);
          }}
        >
          <input
            ref={searchRef}
            name="q"
            key={route.q}
            defaultValue={route.q}
            placeholder="Search articles…"
            aria-label="Search"
            autoComplete="off"
          />
          <SearchHelp />
        </form>
        {!online && <span className="badge offline" title="You can keep reading. Your changes are saved on this device and sent when you are back online.">Offline{pending ? ` · ${pending} waiting` : ""}</span>}
        {online && pending > 0 && <span className="badge">sending {pending} change{pending === 1 ? "" : "s"}…</span>}
        <button className="primary" onClick={() => setAddOpen("")}>
          + Add
        </button>
      </header>

      <Sidebar
        route={route}
        subs={subs}
        counts={counts}
        rules={rules}
        me={me}
        onNavigate={(patch) => {
          go({ q: "", item: null, view: "", ...patch });
          setSelected(null);
          setNavOpen(false);
        }}
        onSignOut={signOut}
      />
      {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} />}

      <main className="content">
        {route.view === "rules" && <RulesView rules={rules} onEdit={setRuleDraft} onChanged={refreshMeta} onOpenStream={(s) => go({ view: "", stream: s, q: "", item: null })} />}
        {route.view === "sources" && <SourcesView subs={subs} onChanged={refreshMeta} onOpenStream={(s) => go({ view: "", stream: s, q: "", item: null })} />}
        {route.view === "settings" && <SettingsView me={me} tab={route.tab || "general"} onTab={(tab) => go({ tab }, { replace: true })} onMe={setMe} onSignOut={signOut} />}
        {route.view === "" && (
          <>
            <ItemList
              title={route.q ? `Search: ${route.q}` : title}
              stream={route.stream}
              query={route.q}
              items={items}
              selected={selected}
              loading={loading || awaiting !== null}
              error={listError}
              hasMore={!!cursor}
              unreadOnly={unreadOnly}
              markReadOnScroll={!!me.settings.markReadOnScroll}
              onUnreadOnly={(v) => {
                setUnreadOnly(v);
                localStorage.setItem("reader-unread-only", v ? "1" : "0");
              }}
              onOpen={(id) => open(id)}
              onState={setState}
              onMore={() => loadItems(false)}
              onRefresh={() => {
                void loadItems(true);
                void refreshMeta();
              }}
              onMarkAll={markAllRead}
              onSaveSearch={() => setRuleDraft({ name: route.q, query: route.q, kind: "monitor", scope: "subscriptions", actions: [], enabled: true })}
              onClearSearch={() => go({ q: "", item: null })}
              onExport={() => setExportOpen(true)}
            />
            {showReader && (
              <Reader
                ref={readerRef}
                id={selected!}
                me={me}
                summary={items.find((i) => i.id === selected)}
                onClose={() => open(null)}
                onState={setState}
                onPrev={() => move(-1)}
                onNext={() => move(1)}
                onOpenItem={(id) => open(id, { replace: true })}
                onTagged={refreshCountsSoon}
              />
            )}
          </>
        )}
      </main>

      {addOpen !== null && (
        <AddDialog
          me={me}
          initial={addOpen}
          folders={[...new Set(subs.map((s) => s.folder).filter((f): f is string => !!f))]}
          onClose={() => setAddOpen(null)}
          onDone={(stream) => {
            setAddOpen(null);
            void refreshMeta();
            if (stream) go({ stream, q: "", item: null, view: "" });
            else void loadItems(true);
            const m = stream?.match(/^feed:(\d+)$/);
            if (m) setAwaiting(Number(m[1]));
          }}
        />
      )}
      {ruleDraft && (
        <RuleEditor
          draft={ruleDraft}
          onClose={() => setRuleDraft(null)}
          onSaved={(r) => {
            setRuleDraft(null);
            void refreshMeta();
            go({ view: "", stream: `rule:${r.id}`, q: "", item: null });
          }}
        />
      )}
      {exportOpen && <ExportDialog stream={route.stream} q={route.q} title={title} onClose={() => setExportOpen(false)} />}
      {help && <Help onClose={() => setHelp(false)} />}
    </div>
  );
}

function Help({ onClose }: { onClose: () => void }) {
  const rows: Array<[string, string]> = [
    ["j / k", "Next / previous article"],
    ["o, Enter", "Open article"],
    ["m", "Toggle read"],
    ["s", "Toggle star"],
    ["v", "Open original"],
    ["f", "Load full text"],
    ["i", "AI summary"],
    ["r", "Refresh"],
    ["/", "Search"],
    ["a", "Add"],
    ["Shift+A", "Mark all as read"],
    ["Esc", "Close"],
  ];
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal small" role="dialog" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
        <h2>Keyboard shortcuts</h2>
        <table className="kbd-table">
          <tbody>
            {rows.map(([k, v]) => (
              <tr key={k}>
                <td>
                  <kbd>{k}</kbd>
                </td>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h3>Search syntax</h3>
        <p className="muted">
          <code>word</code> <code>"exact phrase"</code> <code>-exclude</code> <code>a OR b</code> <code>(…)</code> <code>title:</code> <code>author:</code> <code>site:</code> <code>feed:</code>{" "}
          <code>folder:</code> <code>#tag</code> <code>is:unread|starred</code> <code>has:image|audio|video</code> <code>kind:</code> <code>lang:</code> <code>newer:7d</code> <code>after:2024-01-01</code>{" "}
          <code>/regex/i</code> <code>pre*</code>
        </p>
        <div className="actions">
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
