import { useEffect, useState } from "react";
import { api, timeAgo, type ItemSummary, type Rule, type RuleAction } from "./api";
import { toast, toastError } from "./toast";
import { Hint, InfoTip, SearchHelp } from "./InfoTip";
import { download } from "./Export";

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
  const importFile = async (f: File) => {
    try {
      const form = new FormData();
      form.append("file", f, f.name);
      const r = await api<{ imported: number; skipped: Array<{ name: string; reason: string }> }>("/api/import/rules", { body: form });
      toast(`Added ${r.imported} rule${r.imported === 1 ? "" : "s"}${r.skipped.length ? `. Skipped ${r.skipped.length}: ${r.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}` : ""}.`);
      onChanged();
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <section className="page">
      <div className="page-header">
        <h2>
          Rules &amp; alerts
          <InfoTip>
            <p>
              <strong>Alerts</strong> (also called monitors) collect every new article that matches your words into their own list. They can look in your subscriptions or in all public sources on this server.
            </p>
            <p>
              <strong>Rules</strong> do something with new articles from your subscriptions: add a tag, star, mark as read, hide, notify you, get the full text, summarize or translate.
            </p>
            <p>When the same story comes from many sites, a rule runs only once for it, so you don't get the same alert many times.</p>
          </InfoTip>
        </h2>
        {rules.length > 0 && <button onClick={() => download("/api/export/rules").catch(toastError)}>Export…</button>}
        <label className="button">
          Import…
          <input type="file" accept=".json,application/json" hidden onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0]).finally(() => (e.target.value = ""))} />
        </label>
        <InfoTip>Export saves your rules and alerts to a file. Import adds rules from such a file, for example from another RSSListener account. Rules you already have are skipped.</InfoTip>
        <button className="primary" onClick={() => onEdit({ name: "", query: "", kind: "monitor", scope: "subscriptions", actions: [], enabled: true })}>
          + New
        </button>
      </div>
      {!rules.length && <div className="empty">Nothing here yet. Tip: search for something, then choose “Save as alert”.</div>}
      <ul className="cards">
        {rules.map((r) => (
          <li key={r.id} className={`card ${r.enabled ? "" : "disabled"}`}>
            <div className="card-head">
              <span className="pill">{r.kind === "monitor" ? "Alert" : "Rule"}</span>
              <button className="link strong" onClick={() => onOpenStream(`rule:${r.id}`)}>
                {r.name}
              </button>
              <span className="spacer" />
              <label className="toggle" title={r.enabled ? "Turned on" : "Turned off"}>
                <input type="checkbox" checked={r.enabled} onChange={() => toggle(r)} /> On
              </label>
            </div>
            <code className="query">{r.query}</code>
            <div className="muted small">
              {r.kind === "monitor" && (r.scope === "public" ? "All public sources · " : "Your subscriptions · ")}
              {r.actions.length ? r.actions.map(describeAction).join(", ") : "Only collects"} · {r.match_count} article{r.match_count === 1 ? "" : "s"} found
              {r.last_matched_at ? ` · last ${timeAgo(r.last_matched_at)} ago` : ""}
            </div>
            <div className="card-actions">
              <button onClick={() => onEdit(r)}>Edit</button>
              <button onClick={() => apply(r)}>Run on older articles</button>
              <InfoTip>Also add the tag, star, read or hide action to matching articles you already have. Notifications are not sent for older articles.</InfoTip>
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
      return `translate to ${a.lang}`;
    case "webhook":
      return "send to an app";
    case "email":
      return "email me";
    case "push":
      return "notify my devices";
    case "fulltext":
      return "get full text";
    case "star":
      return "star";
    case "read":
      return "mark as read";
    case "hide":
      return "hide";
    case "summarize":
      return "summarize";
    default:
      return (a as { type: string }).type;
  }
}

export function RuleEditor({ draft, onClose, onSaved }: { draft: Partial<Rule>; onClose: () => void; onSaved: (r: Rule) => void }) {
  const [name, setName] = useState(draft.name ?? "");
  const [query, setQuery] = useState(draft.query ?? "");
  const [kind, setKind] = useState<Rule["kind"]>(draft.kind ?? "monitor");
  const [scope, setScope] = useState<Rule["scope"]>(draft.scope ?? "subscriptions");
  const [actions, setActions] = useState<RuleAction[]>(draft.actions ?? []);
  // New alerts start with what already matches (so "Save as alert" keeps the search results).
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
      toast(draft.id ? "Saved." : kind === "monitor" ? "Alert created." : "Rule created.");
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
        <h2>{draft.id ? "Edit" : "New"} {kind === "monitor" ? "alert" : "rule"}</h2>
        <div className="editor">
          <div className="editor-form">
            <div className="segmented">
              <button className={kind === "monitor" ? "active" : ""} onClick={() => setKind("monitor")}>
                Alert
              </button>
              <button className={kind === "filter" ? "active" : ""} onClick={() => setKind("filter")}>
                Rule
              </button>
            </div>
            <InfoTip>
              <p>
                <strong>Alert:</strong> collects matching articles into their own list, so you can follow a topic.
              </p>
              <p>
                <strong>Rule:</strong> does something with matching articles from your subscriptions, for example tag them or hide them.
              </p>
            </InfoTip>
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Competitor mentions" />
            </label>
            <label>
              <span className="hint">
                Find articles with
                <SearchHelp />
              </span>
              <textarea rows={3} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={'("acme corp" OR acme.com) -jobs newer:30d'} spellCheck={false} />
            </label>
            {previewError && <p className="error small">{previewError}</p>}
            {kind === "monitor" && (
              <label>
                <Hint text="Look in">“Every public source” also searches sites that other people on this server follow. Nobody can see what you search for.</Hint>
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
                <input type="checkbox" checked={has("hide")} onChange={(e) => setAction("hide", e.target.checked)} /> Hide it
              </label>
              <label className="check">
                <input type="checkbox" checked={has("push")} onChange={(e) => setAction("push", e.target.checked)} /> Notify my phone or computer
                <InfoTip>Turn on notifications on each device first: Settings → This device.</InfoTip>
              </label>
              <label className="check">
                <input type="checkbox" checked={has("email")} onChange={(e) => setAction("email", e.target.checked)} /> Email me
              </label>
              <label className="check">
                <input type="checkbox" checked={has("webhook")} onChange={(e) => setAction("webhook", e.target.checked, { webhookId: webhooks[0]?.id })} disabled={!webhooks.length} /> Send to another app
                {has("webhook") && (
                  <select className="inline" value={get("webhook")?.webhookId ?? ""} onChange={(e) => setAction("webhook", true, { webhookId: Number(e.target.value) || undefined })}>
                    <option value="">All my connected apps</option>
                    {webhooks.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name || w.url}
                      </option>
                    ))}
                  </select>
                )}
                <InfoTip>Sends the article to another app or service, for example Slack, Zapier or your own server (a “webhook”). Add one first in Settings → Send to apps.</InfoTip>
              </label>
              <label className="check">
                <input type="checkbox" checked={has("fulltext")} onChange={(e) => setAction("fulltext", e.target.checked)} /> Get the full article text
              </label>
              <label className="check">
                <input type="checkbox" checked={has("summarize")} onChange={(e) => setAction("summarize", e.target.checked)} /> Summarize
              </label>
              <label className="check">
                <input type="checkbox" checked={has("translate")} onChange={(e) => setAction("translate", e.target.checked, { lang: get("translate")?.lang ?? "en" })} /> Translate to
                {has("translate") && <input className="inline" size={3} value={get("translate")?.lang ?? "en"} onChange={(e) => setAction("translate", true, { lang: e.target.value.toLowerCase() })} aria-label="Language code" />}
                {has("translate") && <InfoTip>A two-letter language code: en = English, de = German, es = Spanish, fr = French, ja = Japanese…</InfoTip>}
              </label>
            </fieldset>
            <label className="check">
              <input type="checkbox" checked={applyExisting} onChange={(e) => setApplyExisting(e.target.checked)} />
              <Hint text="Include articles I already have">Older matching articles are added too, and get the tag, star, read or hide action. Notifications are only sent for new articles.</Hint>
            </label>
          </div>
          <div className="editor-preview">
            <h4>Example results · last 14 days</h4>
            {!query.trim() ? (
              <p className="muted small">Type some words to see what would be found.</p>
            ) : preview ? (
              <>
                <p className="muted small">
                  {preview.count} article{preview.count === 1 ? "" : "s"} found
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
