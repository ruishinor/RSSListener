import { useEffect, useRef } from "react";
import { timeAgo, type ItemSummary } from "./api";
import { InfoTip } from "./InfoTip";

interface Props {
  title: string;
  stream: string;
  query: string;
  items: ItemSummary[];
  selected: number | null;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  unreadOnly: boolean;
  markReadOnScroll: boolean;
  onUnreadOnly: (v: boolean) => void;
  onOpen: (id: number) => void;
  onState: (ids: number[], patch: { read?: boolean; starred?: boolean }) => void;
  onMore: () => void;
  onRefresh: () => void;
  onMarkAll: () => void;
  onSaveSearch: () => void;
  onClearSearch: () => void;
  onExport: () => void;
}

const KIND_LABEL: Record<string, string> = { podcast: "Podcast", video: "Video", email: "Newsletter", document: "Document", change: "Page changed", post: "Post" };

export function ItemList(p: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const latest = useRef(p);
  latest.current = p;

  // Infinite scroll.
  useEffect(() => {
    const el = moreRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && latest.current.hasMore && !latest.current.loading) latest.current.onMore();
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Mark read on scroll: items that scroll past the top of the list.
  useEffect(() => {
    if (!p.markReadOnScroll || !listRef.current) return;
    const root = listRef.current;
    const pending = new Set<number>();
    let timer: number | undefined;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const id = Number((e.target as HTMLElement).dataset.id);
          const rootTop = e.rootBounds?.top ?? 0;
          if (!e.isIntersecting && e.boundingClientRect.bottom <= rootTop) {
            const it = latest.current.items.find((i) => i.id === id);
            if (it && !it.read) pending.add(id);
          }
        }
        if (pending.size) {
          clearTimeout(timer);
          timer = window.setTimeout(() => {
            latest.current.onState([...pending], { read: true });
            pending.clear();
          }, 400);
        }
      },
      { root, threshold: 0 },
    );
    root.querySelectorAll<HTMLElement>("[data-id]").forEach((el) => io.observe(el));
    return () => {
      io.disconnect();
      clearTimeout(timer);
    };
  }, [p.markReadOnScroll, p.items.length]);

  // Keep the selected row visible during keyboard navigation.
  useEffect(() => {
    if (p.selected === null) return;
    listRef.current?.querySelector(`[data-id="${p.selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [p.selected]);

  return (
    <section className="list-pane" aria-label="Articles">
      <div className="list-header">
        <h2 title={p.title}>{p.title}</h2>
        <div className="list-tools">
          <label className="toggle" title="Show only unread">
            <input type="checkbox" checked={p.unreadOnly} onChange={(e) => p.onUnreadOnly(e.target.checked)} /> Unread
          </label>
          <button className="icon-btn" title="Refresh (r)" aria-label="Refresh" onClick={p.onRefresh}>
            ↻
          </button>
          <button className="icon-btn" title="Mark all as read (Shift+A)" aria-label="Mark all as read" onClick={p.onMarkAll}>
            ✓
          </button>
          <button className="icon-btn" title="Export or save these articles" aria-label="Export" onClick={p.onExport}>
            ⤓
          </button>
        </div>
      </div>
      {p.query && (
        <div className="search-banner">
          <span>
            Results for <code>{p.query}</code>
          </span>
          <button className="link" onClick={p.onSaveSearch}>
            Save as alert
          </button>
          <InfoTip>Keep this search. New articles that match are collected for you, and you can get a notification or email.</InfoTip>
          <button className="link" onClick={p.onClearSearch}>
            Clear
          </button>
        </div>
      )}
      <div className="list" ref={listRef} role="list">
        {p.items.map((it) => (
          <article
            key={it.id}
            data-id={it.id}
            role="listitem"
            className={`row ${it.read ? "read" : "unread"} ${p.selected === it.id ? "selected" : ""}`}
            onClick={() => p.onOpen(it.id)}
          >
            <div className="row-main">
              <div className="row-meta">
                {it.sourceIcon ? <img className="favicon" src={it.sourceIcon} alt="" loading="lazy" referrerPolicy="no-referrer" /> : null}
                <span className="source">{it.sourceTitle}</span>
                {KIND_LABEL[it.kind] && <span className="pill">{KIND_LABEL[it.kind]}</span>}
                {it.related > 0 && (
                  <span className="pill related" title={`The same story from ${it.related} other source${it.related === 1 ? "" : "s"}`}>
                    +{it.related}
                  </span>
                )}
                <time dateTime={new Date(it.publishedAt).toISOString()} title={new Date(it.publishedAt).toLocaleString()}>
                  {timeAgo(it.publishedAt)}
                </time>
              </div>
              <h3 className="row-title">{it.title}</h3>
              {it.summary && <p className="row-summary">{it.summary}</p>}
              {it.tags.length > 0 && (
                <div className="row-tags">
                  {it.tags.map((t) => (
                    <span key={t} className="tag">
                      #{t}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {it.imageUrl && <img className="thumb" src={it.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />}
            <button
              className={`star ${it.starred ? "on" : ""}`}
              aria-label={it.starred ? "Unstar" : "Star"}
              aria-pressed={it.starred}
              onClick={(e) => {
                e.stopPropagation();
                p.onState([it.id], { starred: !it.starred });
              }}
            >
              {it.starred ? "★" : "☆"}
            </button>
          </article>
        ))}
        {!p.loading && !p.items.length && <div className="empty">{p.error ?? (p.unreadOnly ? "All caught up." : "Nothing here yet.")}</div>}
        {p.error && p.items.length > 0 && <div className="empty error">{p.error}</div>}
        <div ref={moreRef} className="more">
          {p.loading ? <div className="spinner" aria-label="Loading" /> : p.hasMore ? <button onClick={p.onMore}>Load more</button> : null}
        </div>
      </div>
    </section>
  );
}
