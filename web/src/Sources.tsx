import { useMemo, useState } from "react";
import { api, timeAgo, type Subscription } from "./api";
import { CopyField } from "./AddDialog";
import { toast, toastError } from "./toast";

const STATUS_ORDER: Record<string, number> = { dead: 0, error: 1, blocked: 2, active: 3, merged: 4 };

function interval(s: number): string {
  if (!s) return "–";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${+(s / 3600).toFixed(1)} h`;
  return `${+(s / 86400).toFixed(1)} d`;
}

export function SourcesView({ subs, onChanged, onOpenStream }: { subs: Subscription[]; onChanged: () => void; onOpenStream: (s: string) => void }) {
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<Subscription | null>(null);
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
    toast(`Refreshing ${s.title}…`);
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
        <h2>Sources &amp; health</h2>
        <input className="filter" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter sources" />
      </div>
      <p className="muted">
        {subs.length} sources{broken ? `, ${broken} need attention` : ""}. Busy sources are checked more often; quiet ones back off. Sources that support real-time push (WebSub) are updated instantly.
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
                    {s.kind} · {s.folder ?? "no folder"} · {s.url}
                  </div>
                  {s.health.lastError && s.health.status !== "active" && <div className="error small">{s.health.lastError}</div>}
                </td>
                <td>
                  <span className={`status ${s.health.status}`}>{s.health.status}</span>
                  {s.health.websub === "active" && <span className="pill">push</span>}
                  {s.health.errorCount > 0 && <div className="muted small">{s.health.errorCount} failures</div>}
                </td>
                <td>{["feed", "webpage", "bluesky"].includes(s.kind) ? `${interval(s.health.intervalS)} · ${s.health.tier}` : "on arrival"}</td>
                <td>{s.health.lastSuccessAt ? `${timeAgo(s.health.lastSuccessAt)} ago` : "never"}</td>
                <td className="nowrap">
                  {["feed", "webpage", "bluesky"].includes(s.kind) && (
                    <button className="icon-btn" title="Refresh now" onClick={() => refresh(s)}>
                      ↻
                    </button>
                  )}
                  <button className="icon-btn" title="Edit" onClick={() => setEditing(s)}>
                    ✎
                  </button>
                  <button className="icon-btn danger" title="Unsubscribe" onClick={() => unsubscribe(s)}>
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
          Duplicates
          <select name="dedup" defaultValue={sub.options.dedup ?? ""}>
            <option value="">Use my default</option>
            <option value="near">Hide near-duplicates</option>
            <option value="exact">Hide exact duplicates only</option>
            <option value="off">Show everything</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" name="fullText" defaultChecked={!!sub.options.fullText} /> Fetch full article text automatically
        </label>
        {sub.pushUrl && (
          <>
            <p className="muted small">Push endpoint</p>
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
