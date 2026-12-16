import { useEffect, useState } from "react";
import { api, timeAgo, type ItemSummary, type Rule, type RuleAction } from "./api";
import { toast, toastError } from "./toast";

interface Webhook {
  id: number;
  name: string;
  url: string;
}

export function RulesView({ rules, onEdit, onChanged, onOpenStream }: { rules: Rule[]; onEdit: (r: Partial<Rule>) => void; onChanged: () => void; onOpenStream: (s: string) => void }) {
  const toggle = async (r: Rule) => {
    try {
      await api(`/api/rules/${r.id}`, { method: "PATCH", body: { enabled: !r.enabled } });
      onChanged();
    } catch (e) {
      toastError(e);
    }
  };
  const remove = async (r: Rule) => {
    if (!confirm(`Delete "${r.name}"?`)) return;
    await api(`/api/rules/${r.id}`, { method: "DELETE" }).catch(toastError);
    onChanged();
  };
  const apply = async (r: Rule) => {
    try {
      const x = await api<{ applied: number }>(`/api/rules/${r.id}/apply`, { body: {} });
      toast(`Applied to ${x.applied} existing article${x.applied === 1 ? "" : "s"}.`);
      onChanged();
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <section className="page">
      <div className="page-header">
        <h2>Rules &amp; monitors</h2>
        <button className="primary" onClick={() => onEdit({ name: "", query: "", kind: "monitor", scope: "subscriptions", actions: [], enabled: true })}>
          + New
        </button>
      </div>
      <p className="muted">
        <strong>Monitors</strong> collect matching articles into their own feed, optionally from every source on this server. <strong>Rules</strong> act on your subscriptions as articles arrive: tag, star, mark
        read, hide, notify, call webhooks, fetch full text, summarize or translate. Matching runs once per story, so a story syndicated by many outlets triggers one alert.
      </p>
      {!rules.length && <div className="empty">No rules yet. Tip: run a search, then use “Save as monitor”.</div>}
      <ul className="cards">
        {rules.map((r) => (
          <li key={r.id} className={`card ${r.enabled ? "" : "disabled"}`}>
            <div className="card-head">
              <span className="pill">{r.kind === "monitor" ? "Monitor" : "Rule"}</span>
              <button className="link strong" onClick={() => onOpenStream(`rule:${r.id}`)}>
                {r.name}
              </button>
              <span className="spacer" />
              <label className="toggle" title={r.enabled ? "Enabled" : "Disabled"}>
                <input type="checkbox" checked={r.enabled} onChange={() => toggle(r)} /> On
              </label>
            </div>
            <code className="query">{r.query}</code>
            <div className="muted small">
              {r.kind === "monitor" && (r.scope === "public" ? "All public sources · " : "Your subscriptions · ")}
              {r.actions.length ? r.actions.map(describeAction).join(", ") : "No actions"} · {r.match_count} match{r.match_count === 1 ? "" : "es"}
              {r.last_matched_at ? ` · last ${timeAgo(r.last_matched_at)} ago` : ""}
            </div>
            <div className="card-actions">
              <button onClick={() => onEdit(r)}>Edit</button>
              <button onClick={() => apply(r)} title="Apply tag/star/read/hide to articles you already have">
                Apply to existing
              </button>
              <button className="danger" onClick={() => remove(r)}>
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function describeAction(a: RuleAction): string {
  switch (a.type) {
    case "tag":
      return `tag #${a.tag}`;
    case "translate":
      return `translate → ${a.lang}`;
    case "webhook":
      return "webhook";
    case "email":
      return "email alert";
    case "push":
      return "push notification";
    case "fulltext":
      return "full text";
    default:
      return a.type;
  }
}

export function RuleEditor({ draft, onClose, onSaved }: { draft: Partial<Rule>; onClose: () => void; onSaved: (r: Rule) => void }) {
  const [name, setName] = useState(draft.name ?? "");
  const [query, setQuery] = useState(draft.query ?? "");
  const [kind, setKind] = useState<Rule["kind"]>(draft.kind ?? "monitor");
  const [scope, setScope] = useState<Rule["scope"]>(draft.scope ?? "subscriptions");
  const [actions, setActions] = useState<RuleAction[]>(draft.actions ?? []);
  // New monitors start with what already matches (so "Save as monitor" keeps the search results).
  const [applyExisting, setApplyExisting] = useState(!draft.id && (draft.kind ?? "monitor") === "monitor");
  const [preview, setPreview] = useState<{ count: number; sample: ItemSummary[] } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Webhook[]>("/api/webhooks")
      .then(setWebhooks)
      .catch(() => {});
  }, []);

  // Live preview against the last 14 days (debounced).
  useEffect(() => {
    if (!query.trim()) {
      setPreview(null);
      return;
    }
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      try {
        setPreview(await api("/api/rules/preview", { body: { query }, signal: ctl.signal }));
        setPreviewError(null);
      } catch (e) {
        if ((e as Error).name !== "AbortError") setPreviewError((e as Error).message);
      }
    }, 350);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [query]);

  const has = (type: RuleAction["type"]) => actions.some((a) => a.type === type);
  const setAction = (type: RuleAction["type"], on: boolean, extra: Record<string, unknown> = {}) =>
    setActions((prev) => (on ? [...prev.filter((a) => a.type !== type), { type, ...extra } as RuleAction] : prev.filter((a) => a.type !== type)));
  const get = <T extends RuleAction["type"]>(type: T) => actions.find((a) => a.type === type) as Extract<RuleAction, { type: T }> | undefined;

  const save = async () => {
    setBusy(true);
    try {
      const body = { name: name.trim() || query.trim(), query, kind, scope: kind === "monitor" ? scope : "subscriptions", actions, enabled: draft.enabled ?? true };
      const r = draft.id ? await api<Rule>(`/api/rules/${draft.id}`, { method: "PATCH", body }) : await api<Rule>("/api/rules", { body: { ...body, applyToExisting: applyExisting } });
      if (draft.id && applyExisting) await api(`/api/rules/${r.id}/apply`, { body: {} });
      toast(draft.id ? "Saved." : kind === "monitor" ? "Monitor created." : "Rule created.");
      onSaved(r);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide" role="dialog" aria-label="Edit rule" onClick={(e) => e.stopPropagation()}>
        <h2>{draft.id ? "Edit" : "New"} {kind === "monitor" ? "monitor" : "rule"}</h2>
        <div className="editor">
          <div className="editor-form">
            <div className="segmented">
              <button className={kind === "monitor" ? "active" : ""} onClick={() => setKind("monitor")}>
                Monitor
              </button>
              <button className={kind === "filter" ? "active" : ""} onClick={() => setKind("filter")}>
                Rule
              </button>
            </div>
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Competitor mentions" />
            </label>
            <label>
              Matches
              <textarea rows={3} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={'("acme corp" OR acme.com) -jobs newer:30d'} spellCheck={false} />
            </label>
            {previewError && <p className="error small">{previewError}</p>}
            {kind === "monitor" && (
              <label>
                Look in
                <select value={scope} onChange={(e) => setScope(e.target.value as Rule["scope"])}>
                  <option value="subscriptions">My subscriptions</option>
                  <option value="public">Every public source on this server</option>
                </select>
              </label>
            )}
            <fieldset>
              <legend>When an article matches</legend>
              <label className="check">
                <input type="checkbox" checked={has("tag")} onChange={(e) => setAction("tag", e.target.checked, { tag: get("tag")?.tag ?? "" })} /> Tag
                {has("tag") && <input className="inline" value={get("tag")?.tag ?? ""} onChange={(e) => setAction("tag", true, { tag: e.target.value })} placeholder="tag" />}
              </label>
              <label className="check">
                <input type="checkbox" checked={has("star")} onChange={(e) => setAction("star", e.target.checked)} /> Star
              </label>
              <label className="check">
                <input type="checkbox" checked={has("read")} onChange={(e) => setAction("read", e.target.checked)} /> Mark as read
              </label>
              <label className="check">
                <input type="checkbox" checked={has("hide")} onChange={(e) => setAction("hide", e.target.checked)} /> Hide (mute)
              </label>
              <label className="check">
                <input type="checkbox" checked={has("push")} onChange={(e) => setAction("push", e.target.checked)} /> Push notification
                <span className="muted small"> (enable per device in Settings → This device)</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={has("email")} onChange={(e) => setAction("email", e.target.checked)} /> Email me
              </label>
              <label className="check">
                <input type="checkbox" checked={has("webhook")} onChange={(e) => setAction("webhook", e.target.checked, { webhookId: webhooks[0]?.id })} disabled={!webhooks.length} /> Call webhook
                {has("webhook") && (
                  <select className="inline" value={get("webhook")?.webhookId ?? ""} onChange={(e) => setAction("webhook", true, { webhookId: Number(e.target.value) || undefined })}>
                    <option value="">All my webhooks</option>
                    {webhooks.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name || w.url}
                      </option>
                    ))}
                  </select>
                )}
                {!webhooks.length && <span className="muted small"> (add one in Settings → Webhooks)</span>}
              </label>
              <label className="check">
                <input type="checkbox" checked={has("fulltext")} onChange={(e) => setAction("fulltext", e.target.checked)} /> Fetch full text
              </label>
              <label className="check">
                <input type="checkbox" checked={has("summarize")} onChange={(e) => setAction("summarize", e.target.checked)} /> Summarize
              </label>
              <label className="check">
                <input type="checkbox" checked={has("translate")} onChange={(e) => setAction("translate", e.target.checked, { lang: get("translate")?.lang ?? "en" })} /> Translate to
                {has("translate") && <input className="inline" size={3} value={get("translate")?.lang ?? "en"} onChange={(e) => setAction("translate", true, { lang: e.target.value.toLowerCase() })} />}
              </label>
            </fieldset>
            <label className="check">
              <input type="checkbox" checked={applyExisting} onChange={(e) => setApplyExisting(e.target.checked)} /> Include matching articles I already have (tag/star/read/hide apply to them too)
            </label>
          </div>
          <div className="editor-preview">
            <h4>Preview · last 14 days</h4>
            {!query.trim() ? (
              <p className="muted small">Type a query to see what it would match.</p>
            ) : preview ? (
              <>
                <p className="muted small">
                  {preview.count} match{preview.count === 1 ? "" : "es"}
                </p>
                <ul className="preview-list">
                  {preview.sample.map((i) => (
                    <li key={i.id}>
                      <span className="ellipsis">{i.title}</span>
                      <span className="muted small">
                        {i.sourceTitle} · {timeAgo(i.publishedAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <div className="spinner" />
            )}
          </div>
        </div>
        <div className="actions">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save} disabled={busy || !query.trim()}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
