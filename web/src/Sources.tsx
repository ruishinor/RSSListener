import { useMemo, useState } from "react";
import { api, timeAgo, type Subscription } from "./api";
import { CopyField } from "./AddDialog";
import { toast, toastError } from "./toast";
import { Hint, InfoTip } from "./InfoTip";
import { SubscriptionsExport } from "./Export";

const STATUS_ORDER: Record<string, number> = { dead: 0, error: 1, blocked: 2, active: 3, merged: 4 };
const STATUS_LABEL: Record<string, [string, string]> = {
  active: ["Working", "RSSListener gets new articles from this source without problems."],
  error: ["Having problems", "The last checks failed. RSSListener keeps trying and waits a bit longer each time. Often this fixes itself."],
  dead: ["Not working", "This source failed for a long time. It may have moved or closed. Try opening the site, or remove it."],
  blocked: ["Blocked", "The site does not allow automatic reading (robots.txt), or it blocked the server. RSSListener respects this."],
  merged: ["Moved", "The source moved to a new address and was joined with it."],
};
const KIND_LABEL: Record<string, string> = { feed: "Feed", webpage: "Web page", bluesky: "Bluesky", email: "Newsletter", push: "From an app", upload: "Uploads", saved: "Saved pages" };

function interval(s: number): string {
  if (!s) return "–";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${+(s / 3600).toFixed(1)} h`;
  return `${+(s / 86400).toFixed(1)} d`;
}

export function SourcesView({ subs, onChanged, onOpenStream }: { subs: Subscription[]; onChanged: () => void; onOpenStream: (s: string) => void }) {
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<Subscription | null>(null);
  const [exporting, setExporting] = useState(false);
  const list = useMemo(
    () =>
      subs
        .filter((s) => !filter || `${s.title} ${s.url} ${s.folder ?? ""}`.toLowerCase().includes(filter.toLowerCase()))
        .sort((a, b) => (STATUS_ORDER[a.health.status] ?? 9) - (STATUS_ORDER[b.health.status] ?? 9) || a.title.localeCompare(b.title)),
    [subs, filter],
  );
  const broken = subs.filter((s) => s.health.status === "error" || s.health.status === "dead").length;

  const refresh = async (s: Subscription) => {
    await api(`/api/subscriptions/${s.id}/refresh`, { body: {} }).catch(toastError);
    toast(`Checking ${s.title} for new articles…`);
    setTimeout(onChanged, 3000);
  };
  const unsubscribe = async (s: Subscription) => {
    if (!confirm(`Unsubscribe from "${s.title}"? Starred and tagged articles are kept.`)) return;
    await api(`/api/subscriptions/${s.id}`, { method: "DELETE" }).catch(toastError);
    onChanged();
  };

  return (
    <section className="page">
      <div className="page-header">
        <h2>
          Subscriptions
          <InfoTip>
            <p>RSSListener checks busy sources often and quiet ones less often, to save work for you and for the websites.</p>
            <p>Some sites tell RSSListener right away when they publish (marked “instant”). These update within seconds.</p>
          </InfoTip>
        </h2>
        <input className="filter" placeholder="Find…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Find a subscription" />
        <button onClick={() => setExporting(true)}>Export…</button>
      </div>
      <p className="muted">
        {subs.length} subscription{subs.length === 1 ? "" : "s"}
        {broken ? ` · ${broken} need${broken === 1 ? "s" : ""} attention` : ""}
      </p>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Source</th>
              <th>Status</th>
              <th>Checked every</th>
              <th>Last update</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((s) => (
              <tr key={s.id} className={`status-${s.health.status}`}>
                <td>
                  <button className="link strong" onClick={() => onOpenStream(`feed:${s.sourceId}`)}>
                    {s.title}
                  </button>
                  <div className="muted small ellipsis" title={s.url}>
                    {KIND_LABEL[s.kind] ?? s.kind} · {s.folder ?? "no folder"} · {s.url}
                  </div>
                  {s.health.lastError && s.health.status !== "active" && <div className="error small">{s.health.lastError}</div>}
                </td>
                <td>
                  <span className={`status ${s.health.status}`}>{STATUS_LABEL[s.health.status]?.[0] ?? s.health.status}</span>
                  {STATUS_LABEL[s.health.status] && <InfoTip>{STATUS_LABEL[s.health.status][1]}</InfoTip>}
                  {s.health.websub === "active" && <span className="pill">instant</span>}
                  {s.health.errorCount > 0 && <div className="muted small">failed {s.health.errorCount} time{s.health.errorCount === 1 ? "" : "s"}</div>}
                </td>
                <td>{["feed", "webpage", "bluesky"].includes(s.kind) ? interval(s.health.intervalS) : "when it arrives"}</td>
                <td>{s.health.lastSuccessAt ? `${timeAgo(s.health.lastSuccessAt)} ago` : "never"}</td>
                <td className="nowrap">
                  {["feed", "webpage", "bluesky"].includes(s.kind) && (
                    <button className="icon-btn" title="Check now" aria-label="Check now" onClick={() => refresh(s)}>
                      ↻
                    </button>
                  )}
                  <button className="icon-btn" title="Edit" aria-label="Edit" onClick={() => setEditing(s)}>
                    ✎
                  </button>
                  <button className="icon-btn danger" title="Unsubscribe" aria-label="Unsubscribe" onClick={() => unsubscribe(s)}>
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {exporting && <SubscriptionsExport folders={[...new Set(subs.map((s) => s.folder).filter((f): f is string => !!f))].sort()} onClose={() => setExporting(false)} />}
      {editing && (
        <EditSubscription
          sub={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

function EditSubscription({ sub, onClose, onSaved }: { sub: Subscription; onClose: () => void; onSaved: () => void }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          try {
            await api(`/api/subscriptions/${sub.id}`, {
              method: "PATCH",
              body: {
                title: String(f.get("title") ?? "") || null,
                folder: String(f.get("folder") ?? "") || null,
                options: { fullText: f.get("fullText") === "on", dedup: String(f.get("dedup") || "") || undefined },
              },
            });
            onSaved();
          } catch (err) {
            toastError(err);
          }
        }}
      >
        <h2>Edit subscription</h2>
        <label>
          Name
          <input name="title" defaultValue={sub.title} />
        </label>
        <label>
          Folder
          <input name="folder" defaultValue={sub.folder ?? ""} />
        </label>
        <label>
          <Hint text="Same story from several sites">When several sites publish the same story, RSSListener can show it only once. The other copies are listed under “Also covered by”.</Hint>
          <select name="dedup" defaultValue={sub.options.dedup ?? ""}>
            <option value="">Use my default</option>
            <option value="near">Show once, even if worded a bit differently</option>
            <option value="exact">Show once only if exactly the same</option>
            <option value="off">Always show every copy</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" name="fullText" defaultChecked={!!sub.options.fullText} />
          <Hint text="Get the whole article">Some sites only share the first lines of each article. With this on, RSSListener downloads the full text from the website for you.</Hint>
        </label>
        {sub.pushUrl && (
          <>
            <p className="muted small">
              <Hint text="Address for other apps">Apps and scripts send new items to this private address. Keep it secret: anyone with it can add items here.</Hint>
            </p>
            <CopyField value={sub.pushUrl} />
          </>
        )}
        <p className="muted small ellipsis">{sub.url}</p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary">Save</button>
        </div>
      </form>
    </div>
  );
}
