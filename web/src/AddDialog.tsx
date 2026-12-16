import { useEffect, useState } from "react";
import { api, type Me, type SourceOption } from "./api";
import { toast, toastError } from "./toast";

type Tab = "subscribe" | "save" | "upload" | "newsletter" | "push" | "opml";

interface Props {
  me: Me;
  initial: string;
  folders: string[];
  onClose: () => void;
  onDone: (stream?: string) => void;
}

const KIND_INFO: Record<string, string> = {
  feed: "Feed",
  webpage: "Web page",
  bluesky: "Bluesky",
};

export function AddDialog({ me, initial, folders, onClose, onDone }: Props) {
  const [tab, setTab] = useState<Tab>("subscribe");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const tabs: Array<[Tab, string]> = [
    ["subscribe", "Subscribe"],
    ["save", "Read later"],
    ["upload", "Upload"],
    ["newsletter", "Newsletters"],
    ["push", "Push / webhook in"],
    ["opml", "Import OPML"],
  ];
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-label="Add content" onClick={(e) => e.stopPropagation()}>
        <div className="tabs" role="tablist">
          {tabs.map(([t, label]) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {label}
            </button>
          ))}
        </div>
        {tab === "subscribe" && <Subscribe initial={initial} folders={folders} me={me} onDone={onDone} />}
        {tab === "save" && <SaveLater onDone={onDone} />}
        {tab === "upload" && <Upload onDone={onDone} />}
        {tab === "newsletter" && <Newsletter me={me} />}
        {tab === "push" && <Push folders={folders} />}
        {tab === "opml" && <Opml onDone={onDone} />}
      </div>
    </div>
  );
}

function Subscribe({ initial, folders, me, onDone }: { initial: string; folders: string[]; me: Me; onDone: (s?: string) => void }) {
  const [url, setUrl] = useState(initial);
  const [options, setOptions] = useState<SourceOption[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [folder, setFolder] = useState("");
  const [fullText, setFullText] = useState(false);
  const [dedup, setDedup] = useState("");
  const [selectors, setSelectors] = useState({ item: "", title: "", link: "", date: "", content: "" });
  const [change, setChange] = useState({ changeSelector: "", ignore: "", minChange: "", render: false, visual: false });

  const discover = async (value = url) => {
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    setOptions(null);
    try {
      const r = await api<{ options: SourceOption[] }>("/api/discover", { body: { url: value.trim() } });
      setOptions(r.options);
      if (!r.options.length) setError("No feed or usable content found at that address.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (initial) void discover(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const subscribe = async (o: SourceOption) => {
    const config: Record<string, unknown> = { ...(o.config ?? {}) };
    if (o.kind === "webpage" && config.mode === "selectors") {
      const sel = Object.fromEntries(Object.entries(selectors).filter(([, v]) => v.trim()));
      if (!sel.item) return toast("A CSS selector for each item is required.", { kind: "error" });
      config.selectors = sel;
    }
    if (o.kind === "webpage" && config.mode === "change") {
      if (change.changeSelector) config.changeSelector = change.changeSelector;
      if (change.ignore) config.ignore = change.ignore.split("\n").map((s) => s.trim()).filter(Boolean);
      if (change.minChange) config.minChange = Number(change.minChange);
      if (change.render && change.visual) config.visual = true;
    }
    if (o.kind === "webpage" && change.render) config.render = "browser";
    try {
      const r = await api<{ id: number; sourceId: number }>("/api/subscriptions", {
        body: { kind: o.kind, url: o.url, title: o.title, config, folder: folder || undefined, options: { fullText: fullText || undefined, dedup: dedup || undefined } },
      });
      toast(`Subscribed to ${o.title || new URL(o.url).hostname}.`);
      onDone(`feed:${r.sourceId}`);
    } catch (e) {
      toastError(e);
    }
  };

  return (
    <div className="tab-body">
      <form
        className="row-form"
        onSubmit={(e) => {
          e.preventDefault();
          void discover();
        }}
      >
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="Website, feed, YouTube/Reddit/GitHub/Mastodon/Bluesky/Telegram/podcast URL"
          aria-label="Address"
          autoFocus
          inputMode="url"
        />
        <button className="primary" disabled={busy}>
          {busy ? "Looking…" : "Find"}
        </button>
      </form>
      <p className="muted small">
        Pages without a feed can be followed by auto-detecting their article list, with CSS selectors, or by watching for changes.
        {me.features.browserRendering ? " JavaScript-heavy pages can be rendered in a headless browser." : ""}
        {me.features.bridges.rsshub || me.features.bridges.rssBridge ? " Closed platforms go through the configured bridge." : ""}
      </p>
      {error && <p className="error">{error}</p>}
      {options && options.length > 0 && (
        <>
          <div className="grid2">
            <label>
              Folder
              <input list="folders" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="(none)" />
              <datalist id="folders">
                {folders.map((f) => (
                  <option key={f} value={f} />
                ))}
              </datalist>
            </label>
            <label>
              Duplicates
              <select value={dedup} onChange={(e) => setDedup(e.target.value)}>
                <option value="">Default ({me.settings.dedup ?? "near"})</option>
                <option value="near">Hide near-duplicates</option>
                <option value="exact">Hide exact duplicates only</option>
                <option value="off">Show everything</option>
              </select>
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={fullText} onChange={(e) => setFullText(e.target.checked)} /> Fetch full article text automatically
          </label>
          <ul className="options">
            {options.map((o, i) => {
              const mode = (o.config?.mode as string | undefined) ?? (o.kind === "webpage" ? "auto" : undefined);
              return (
                <li key={i} className="option">
                  <div>
                    <strong>{o.title || o.url}</strong>{" "}
                    <span className="pill">
                      {KIND_INFO[o.kind] ?? o.kind}
                      {mode && o.kind === "webpage" ? ` · ${mode}` : ""}
                    </span>
                    <div className="muted small ellipsis">{o.url}</div>
                    {o.note && <div className="muted small">{o.note}</div>}
                    {o.kind === "webpage" && mode === "selectors" && (
                      <div className="grid2 tight">
                        {(Object.keys(selectors) as Array<keyof typeof selectors>).map((k) => (
                          <label key={k}>
                            {k}
                            <input value={selectors[k]} onChange={(e) => setSelectors({ ...selectors, [k]: e.target.value })} placeholder={k === "item" ? "article.post" : k === "link" ? "a@href" : ""} />
                          </label>
                        ))}
                      </div>
                    )}
                    {o.kind === "webpage" && mode === "change" && (
                      <div className="grid2 tight">
                        <label>
                          Watch only (CSS selector)
                          <input value={change.changeSelector} onChange={(e) => setChange({ ...change, changeSelector: e.target.value })} placeholder="#price" />
                        </label>
                        <label>
                          Minimum change (characters)
                          <input type="number" min={0} value={change.minChange} onChange={(e) => setChange({ ...change, minChange: e.target.value })} placeholder="1" />
                        </label>
                        <label className="span2">
                          Ignore lines matching (regex, one per line)
                          <textarea rows={2} value={change.ignore} onChange={(e) => setChange({ ...change, ignore: e.target.value })} placeholder={"Updated \\d+ minutes ago"} />
                        </label>
                      </div>
                    )}
                    {o.kind === "webpage" && me.features.browserRendering && (
                      <label className="check small">
                        <input type="checkbox" checked={change.render} onChange={(e) => setChange({ ...change, render: e.target.checked })} /> Render with a browser (slower)
                      </label>
                    )}
                    {o.kind === "webpage" && mode === "change" && change.render && (
                      <label className="check small">
                        <input type="checkbox" checked={change.visual} onChange={(e) => setChange({ ...change, visual: e.target.checked })} /> Also compare screenshots (visual changes)
                      </label>
                    )}
                  </div>
                  <button className="primary" onClick={() => subscribe(o)}>
                    Subscribe
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function SaveLater({ onDone }: { onDone: (s?: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="tab-body"
      onSubmit={async (e) => {
        e.preventDefault();
        const url = String(new FormData(e.currentTarget).get("url") ?? "").trim();
        setBusy(true);
        try {
          await api("/api/save", { body: { url } });
          toast("Saved to Read later.");
          onDone("folder:Saved");
        } catch (err) {
          toastError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="muted">Save any page. The article is extracted and kept, even if the page changes or disappears. On a phone, install Reader and use the system Share menu.</p>
      <div className="row-form">
        <input name="url" type="url" required placeholder="https://…" autoFocus aria-label="Page address" />
        <button className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

function Upload({ onDone }: { onDone: (s?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [keep, setKeep] = useState(false);
  const [drag, setDrag] = useState(false);
  const send = async (files: FileList | File[]) => {
    if (!files.length) return;
    const form = new FormData();
    for (const f of files) form.append("file", f, f.name);
    setBusy(true);
    try {
      const r = await api<{ results: Array<{ filename: string; type: string; imported?: number }> }>(`/api/uploads${keep ? "?keep=1" : ""}`, { body: form });
      toast(r.results.map((x) => (x.type === "opml" ? `Imported ${x.imported ?? 0} subscriptions` : `Added ${x.filename}`)).join(", "));
      onDone(r.results.every((x) => x.type === "opml") ? undefined : "folder:Uploads");
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="tab-body">
      <label
        className={`dropzone ${drag ? "drag" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          void send(e.dataTransfer.files);
        }}
      >
        <input type="file" multiple hidden accept=".pdf,.eml,.md,.markdown,.html,.htm,.txt,.xml,.rss,.atom,.json,.opml" onChange={(e) => e.target.files && send(e.target.files)} />
        {busy ? "Processing…" : "Drop files here or click to choose: PDF, email (.eml), Markdown, HTML, text, feed or OPML files"}
      </label>
      <label className="check">
        <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> Keep the original file (by default only the extracted text is kept)
      </label>
    </div>
  );
}

function Newsletter({ me }: { me: Me }) {
  return (
    <div className="tab-body">
      <p>Subscribe to newsletters with this private address. Each sender becomes its own feed in the “Newsletters” folder.</p>
      <CopyField value={me.inboundAddress} />
      <p className="muted small">
        Use plus-addressing to sort: <code>{me.inboundAddress.replace("@", "+tech@")}</code> files mail into a “tech” folder. Tracking pixels are removed, links are cleaned, and unsubscribe links are kept.
      </p>
    </div>
  );
}

function Push({ folders }: { folders: string[] }) {
  const [result, setResult] = useState<string | null>(null);
  return (
    <form
      className="tab-body"
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        try {
          const r = await api<{ pushUrl: string }>("/api/subscriptions/push", { body: { title: f.get("title"), folder: f.get("folder") || undefined } });
          setResult(r.pushUrl);
        } catch (err) {
          toastError(err);
        }
      }}
    >
      <p className="muted">Create a private endpoint that accepts items from scripts, IFTTT/Zapier/n8n, monitoring tools or CI. POST RSS/Atom, JSON Feed, or JSON like <code>{`{"title":"…","url":"…","body":"…"}`}</code>.</p>
      {result ? (
        <>
          <CopyField value={result} />
          <pre className="code">{`curl -X POST -H 'content-type: application/json' \\\n  -d '{"title":"Deploy finished","body":"All green"}' \\\n  ${result}`}</pre>
        </>
      ) : (
        <div className="grid2">
          <label>
            Name
            <input name="title" required placeholder="Alerts" />
          </label>
          <label>
            Folder
            <input name="folder" list="push-folders" placeholder="Push" />
            <datalist id="push-folders">
              {folders.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </label>
          <button className="primary">Create endpoint</button>
        </div>
      )}
    </form>
  );
}

function Opml({ onDone }: { onDone: (s?: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="tab-body">
      <p className="muted">Import subscriptions exported from another reader (Inoreader, Feedly, Miniflux, FreshRSS, NetNewsWire…). Folders are kept.</p>
      <input
        type="file"
        accept=".opml,.xml,text/x-opml,text/xml"
        disabled={busy}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          setBusy(true);
          try {
            const form = new FormData();
            form.append("file", f, f.name);
            const r = await api<{ imported: number; failed: Array<{ url: string; error: string }> }>("/api/opml/import", { body: form });
            toast(`Imported ${r.imported} subscription${r.imported === 1 ? "" : "s"}${r.failed.length ? `, ${r.failed.length} failed` : ""}.`);
            onDone();
          } catch (err) {
            toastError(err);
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}

export function CopyField({ value }: { value: string }) {
  return (
    <div className="row-form">
      <input readOnly value={value} onFocus={(e) => e.target.select()} aria-label="Value to copy" />
      <button
        type="button"
        onClick={async () => {
          await navigator.clipboard?.writeText(value);
          toast("Copied.");
        }}
      >
        Copy
      </button>
    </div>
  );
}
