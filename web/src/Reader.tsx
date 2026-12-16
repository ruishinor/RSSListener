import { useCallback, useEffect, useImperativeHandle, useState, type Ref } from "react";
import { api, formatDuration, isOfflineError, mutate, type ItemDetail, type ItemSummary, type Me } from "./api";
import { toast, toastError } from "./toast";
import { InfoTip } from "./InfoTip";
import { ArticleExport } from "./Export";

export interface ReaderHandle {
  fullText: () => void;
  summarize: () => void;
}

interface Props {
  ref?: Ref<ReaderHandle | null>;
  id: number;
  me: Me;
  summary?: ItemSummary;
  onClose: () => void;
  onState: (ids: number[], patch: { read?: boolean; starred?: boolean }) => void;
  onPrev: () => void;
  onNext: () => void;
  onOpenItem: (id: number) => void;
  onTagged: () => void;
}

const LANGS: Array<[string, string]> = [
  ["en", "English"],
  ["de", "German"],
  ["fr", "French"],
  ["es", "Spanish"],
  ["it", "Italian"],
  ["pt", "Portuguese"],
  ["nl", "Dutch"],
  ["pl", "Polish"],
  ["sv", "Swedish"],
  ["uk", "Ukrainian"],
  ["ru", "Russian"],
  ["tr", "Turkish"],
  ["ar", "Arabic"],
  ["hi", "Hindi"],
  ["zh", "Chinese"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
];

export function Reader({ ref, id, me, summary, onClose, onState, onPrev, onNext, onOpenItem, onTagged }: Props) {
  const [item, setItem] = useState<ItemDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showFull, setShowFull] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [ai, setAi] = useState<Record<string, { content: string; provider: string; providerName?: string; model?: string | null }>>({});
  const [lang, setLang] = useState(me.settings.targetLang ?? (navigator.language || "en").slice(0, 2));

  useEffect(() => {
    let alive = true;
    setItem(null);
    setError(null);
    setAi({});
    setShowFull(false);
    api<ItemDetail>(`/api/items/${id}`)
      .then((d) => {
        if (!alive) return;
        setItem(d);
        setShowFull(!!d.fullHtml);
        const cached: typeof ai = {};
        for (const e of d.enrichments) if (!cached[e.task]) cached[e.task] = { content: e.content, provider: e.provider, providerName: e.providerName, model: e.model };
        setAi(cached);
      })
      .catch((e) => alive && setError(isOfflineError(e) ? "This article isn't available offline." : (e as Error).message));
    document.querySelector(".reader-scroll")?.scrollTo({ top: 0 });
    return () => {
      alive = false;
    };
  }, [id]);

  // Reflect list-level state changes (read/star) in the open article.
  const view = item && summary ? { ...item, read: summary.read, starred: summary.starred } : item;

  const fullText = useCallback(async () => {
    if (!item) return;
    if (item.fullHtml) return setShowFull((v) => !v);
    setBusy("fulltext");
    try {
      const r = await api<{ ok: boolean; item: ItemDetail }>(`/api/items/${item.id}/fulltext`, { body: {} });
      if (!r.ok) toast("Couldn't extract the full article from the page.", { kind: "error" });
      setItem(r.item);
      setShowFull(!!r.item.fullHtml);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  }, [item]);

  const runAi = useCallback(
    async (task: string, force = false) => {
      if (!item) return;
      setBusy(task);
      try {
        const r = await api<{ content: string; provider: string; providerName?: string; model?: string }>(`/api/items/${item.id}/ai`, { body: { task, force } });
        setAi((prev) => ({ ...prev, [task]: r }));
      } catch (e) {
        toastError(e);
      } finally {
        setBusy(null);
      }
    },
    [item],
  );

  useImperativeHandle(ref, () => ({ fullText: () => void fullText(), summarize: () => void runAi("summary") }), [fullText, runAi]);

  if (error)
    return (
      <section className="reader-pane">
        <ReaderBar onClose={onClose} onPrev={onPrev} onNext={onNext} />
        <div className="empty">{error}</div>
      </section>
    );
  if (!view)
    return (
      <section className="reader-pane">
        <ReaderBar onClose={onClose} onPrev={onPrev} onNext={onNext} />
        <div className="empty">
          <div className="spinner" />
        </div>
      </section>
    );

  const html = showFull && view.fullHtml ? view.fullHtml : view.html;
  const audio = view.enclosures.filter((e) => e.type?.startsWith("audio/"));
  const video = view.enclosures.filter((e) => e.type?.startsWith("video/"));
  const transcripts = (view.meta.transcripts as Array<{ url: string }> | undefined) ?? [];
  const translateKey = `translate:${lang}`;

  return (
    <section className="reader-pane" aria-label="Article">
      <ReaderBar onClose={onClose} onPrev={onPrev} onNext={onNext}>
        <button className={`icon-btn ${view.starred ? "on" : ""}`} title="Star (s)" aria-pressed={view.starred} onClick={() => onState([view.id], { starred: !view.starred })}>
          {view.starred ? "★" : "☆"}
        </button>
        <button className="icon-btn" title="Mark unread (m)" onClick={() => onState([view.id], { read: !view.read })}>
          {view.read ? "●" : "○"}
        </button>
        {view.url && (
          <button className="icon-btn" title="Share" onClick={() => share(view)} aria-label="Share">
            ⇪
          </button>
        )}
        <ArticleExport id={view.id} />
        {view.url && (
          <a className="icon-btn" href={view.url} target="_blank" rel="noopener noreferrer" title="Open original (v)">
            ↗
          </a>
        )}
      </ReaderBar>
      <div className="reader-scroll">
        <article className="article" lang={view.lang ?? undefined}>
          <div className="article-meta">
            <span className="source">{view.sourceTitle}</span>
            {view.author && <span> · {view.author}</span>}
            <span> · {new Date(view.publishedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>
            {view.wordCount > 0 && <span> · {Math.max(1, Math.round(view.wordCount / 230))} min read</span>}
          </div>
          <h1>{view.url ? <a href={view.url} target="_blank" rel="noopener noreferrer">{view.title}</a> : view.title}</h1>

          <div className="article-tools">
            <button onClick={fullText} disabled={busy === "fulltext"} title="Get the whole article from the website (f)">
              {busy === "fulltext" ? "Loading…" : view.fullHtml ? (showFull ? "Show short version" : "Show full text") : "Full text"}
            </button>
            <button onClick={() => runAi("summary", !!ai.summary)} disabled={busy === "summary"} title="Summarize (i)">
              {busy === "summary" ? "Summarizing…" : ai.summary ? "Re-summarize" : "Summarize"}
            </button>
            <span className="split">
              <button onClick={() => runAi(translateKey)} disabled={busy === translateKey}>
                {busy === translateKey ? "Translating…" : "Translate"}
              </button>
              <select value={lang} onChange={(e) => setLang(e.target.value)} aria-label="Target language">
                {LANGS.map(([c, n]) => (
                  <option key={c} value={c}>
                    {n}
                  </option>
                ))}
              </select>
            </span>
            {(audio.length > 0 || video.length > 0 || transcripts.length > 0) && (
              <button onClick={() => runAi("transcript")} disabled={busy === "transcript"}>
                {busy === "transcript" ? "Transcribing…" : "Transcript"}
              </button>
            )}
            <TagEditor item={view} onChange={(tags) => (setItem({ ...view, tags }), onTagged())} />
          </div>

          {Object.entries(ai).map(([task, r]) => (
            <aside key={task} className={`enrichment ${task.split(":")[0]}`}>
              <header>
                <strong>{task === "summary" ? "Summary" : task.startsWith("translate:") ? `Translation (${task.slice(10)})` : task === "transcript" ? "Transcript" : task}</strong>
                <span className="muted small" title={r.model ?? undefined}>
                  {r.providerName ?? r.provider}
                  {r.provider === "extractive" && (
                    <InfoTip>This summary was made without AI: RSSListener picked the most important sentences from the article. Set up an AI in Settings → AI for written summaries.</InfoTip>
                  )}
                </span>
              </header>
              <div className="enrichment-body">{r.content}</div>
            </aside>
          ))}

          {audio.map((e) => (
            <div key={e.url} className="media">
              <audio controls preload="none" src={e.proxiedUrl ?? e.url} />
              {e.durationS ? <span className="muted small">{formatDuration(e.durationS)}</span> : null}
            </div>
          ))}
          {video.map((e) => (
            <video key={e.url} controls preload="none" src={e.proxiedUrl ?? e.url} className="media" />
          ))}
          {view.imageUrl && !html.includes("<img") && !html.includes("<iframe") && <img className="lead" src={view.imageUrl} alt="" referrerPolicy="no-referrer" />}

          {/* Server-sanitized HTML (allowlist sanitizer, trackers removed, media proxied). */}
          <div className="article-body" dangerouslySetInnerHTML={{ __html: html }} />

          {view.relatedItems.length > 0 && (
            <section className="related">
              <h4>Also covered by</h4>
              <ul>
                {view.relatedItems.map((r) => (
                  <li key={r.id}>
                    <button className="link" onClick={() => onOpenItem(r.id)}>
                      {r.title}
                    </button>{" "}
                    <span className="muted small">
                      {r.sourceTitle}
                      {r.duplicate ? " · same text" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {view.matchedRules.length > 0 && <p className="muted small">Found by: {view.matchedRules.map((r) => r.name).join(", ")}</p>}
          {view.dedupReason && (
            <p className="muted small">
              Shown once with similar articles
              <InfoTip>Other sites published the same or a very similar story. RSSListener shows it once and lists the others under “Also covered by”. You can change this per subscription.</InfoTip>
            </p>
          )}
        </article>
      </div>
    </section>
  );
}

function ReaderBar({ onClose, onPrev, onNext, children }: { onClose: () => void; onPrev: () => void; onNext: () => void; children?: React.ReactNode }) {
  return (
    <div className="rsslistener-bar">
      <button className="icon-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
        ←
      </button>
      <button className="icon-btn" onClick={onPrev} title="Previous (k)" aria-label="Previous">
        ↑
      </button>
      <button className="icon-btn" onClick={onNext} title="Next (j)" aria-label="Next">
        ↓
      </button>
      <span className="spacer" />
      {children}
    </div>
  );
}

function TagEditor({ item, onChange }: { item: ItemDetail; onChange: (tags: string[]) => void }) {
  const [adding, setAdding] = useState(false);
  const set = async (tag: string, add: boolean) => {
    const next = add ? [...new Set([...item.tags, tag])] : item.tags.filter((t) => t !== tag);
    onChange(next);
    try {
      await mutate(`/api/items/${item.id}/tags`, { tag, add });
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <span className="tags">
      {item.tags.map((t) => (
        <span key={t} className="tag">
          #{t}{" "}
          <button className="link" aria-label={`Remove tag ${t}`} onClick={() => set(t, false)}>
            ×
          </button>
        </span>
      ))}
      {adding ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const v = String(new FormData(e.currentTarget).get("tag") ?? "")
              .trim()
              .replace(/^#/, "");
            if (v) void set(v, true);
            setAdding(false);
          }}
        >
          <input name="tag" autoFocus placeholder="tag" onBlur={() => setAdding(false)} size={10} />
        </form>
      ) : (
        <button onClick={() => setAdding(true)}># Tag</button>
      )}
    </span>
  );
}

async function share(item: ItemDetail) {
  if (!item.url) return;
  if (navigator.share) {
    await navigator.share({ title: item.title, url: item.url }).catch(() => {});
    return;
  }
  await navigator.clipboard?.writeText(item.url);
  toast("Link copied.");
}
