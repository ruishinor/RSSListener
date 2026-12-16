import { useEffect, useRef, useState } from "react";
import { toast, toastError } from "./toast";
import { Hint, InfoTip } from "./InfoTip";
import { StreamPicker } from "./StreamPicker";

/** Download a file from the API. Errors become a readable message instead of a broken file. */
export async function download(url: string): Promise<void> {
  const res = await fetch(url, { headers: { "x-requested-with": "rsslistener" } });
  if (!res.ok) {
    let msg = `Download failed (${res.status})`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {
      /* not JSON */
    }
    throw new Error(msg);
  }
  const cd = res.headers.get("content-disposition") ?? "";
  const name = decodeURIComponent(cd.match(/filename\*=UTF-8''([^;]+)/i)?.[1] ?? "") || cd.match(/filename="([^"]+)"/i)?.[1] || "rsslistener-export";
  const href = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

const FORMATS: Array<{ id: "html" | "md" | "csv" | "json"; label: string; ext: string; info: string }> = [
  { id: "html", label: "Web page", ext: ".html", info: "Opens in any web browser. You can print it or save it as a PDF." },
  { id: "md", label: "Markdown", ext: ".md", info: "Plain text with simple formatting. Good for notes apps like Obsidian, Joplin, Notion or Logseq." },
  { id: "csv", label: "Spreadsheet", ext: ".csv", info: "A table for Excel, Numbers, Google Sheets or LibreOffice. One row per article." },
  { id: "json", label: "Data", ext: ".json", info: "Structured data for developers and other programs." },
];

const AMOUNTS: Array<[number, string]> = [
  [50, "Newest 50"],
  [200, "Newest 200"],
  [1000, "Newest 1,000"],
  [5000, "All (up to 5,000)"],
];

function exportUrl(p: { stream: string; q: string; format: string; content: string; limit: number; unread: boolean; title: string; view?: boolean }) {
  const s = new URLSearchParams({ format: p.format, content: p.content, limit: String(p.limit), title: p.title });
  if (p.stream && p.stream !== "all") s.set("stream", p.stream);
  if (p.q) s.set("q", p.q);
  if (p.unread) s.set("unread", "1");
  if (p.view) s.set("view", "1");
  return `/api/export/items?${s}`;
}

function useEscape(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

/** Export a list of articles: the current view, or any folder, tag or alert. */
export function ExportDialog({ stream: initialStream, q, title, onClose, pickStream = false }: { stream: string; q: string; title: string; onClose: () => void; pickStream?: boolean }) {
  useEscape(onClose);
  const [stream, setStream] = useState(initialStream);
  const [format, setFormat] = useState<(typeof FORMATS)[number]["id"]>("html");
  const [content, setContent] = useState("full");
  const [limit, setLimit] = useState(200);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState(false);
  const name = pickStream ? (stream === "all" ? "All articles" : title) : title;
  const params = { stream, q, format, content, limit, unread, title: name };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-label="Export articles" onClick={(e) => e.stopPropagation()}>
        <h2>
          Export articles
          <InfoTip>Make a copy of articles to keep, share or use in another app. Nothing is deleted from RSSListener.</InfoTip>
        </h2>
        {pickStream ? (
          <label>
            Articles from
            <StreamPicker value={stream} onChange={setStream} />
          </label>
        ) : (
          <p className="muted">
            From: <strong>{title}</strong>
            {q ? (
              <>
                {" "}
                · search <code>{q}</code>
              </>
            ) : null}
          </p>
        )}

        <fieldset className="choice-cards">
          <legend>File type</legend>
          {FORMATS.map((f) => (
            <label key={f.id} className={`choice ${format === f.id ? "on" : ""}`}>
              <input type="radio" name="format" value={f.id} checked={format === f.id} onChange={() => setFormat(f.id)} />
              <span>
                <strong>{f.label}</strong> <span className="muted small">{f.ext}</span>
              </span>
              <InfoTip>{f.info}</InfoTip>
            </label>
          ))}
        </fieldset>

        <div className="grid2">
          <label>
            What to include
            <select value={content} onChange={(e) => setContent(e.target.value)}>
              <option value="full">Whole articles</option>
              <option value="summary">Title, link and short text</option>
              <option value="titles">Only titles and links</option>
            </select>
          </label>
          <label>
            How many
            <select value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
              {AMOUNTS.map(([n, l]) => (
                <option key={n} value={n}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={unread} onChange={(e) => setUnread(e.target.checked)} /> Only unread articles
        </label>
        {content === "full" && (
          <p className="muted small">
            <Hint text="About whole articles">Some sites only share the first lines. Use “Full text” on an article, or turn on “Get the whole article” for the subscription, to get more.</Hint>
          </p>
        )}

        <div className="actions">
          <button onClick={onClose}>Cancel</button>
          {format === "html" && (
            <button onClick={() => window.open(exportUrl({ ...params, view: true }), "_blank", "noopener")}>
              Save as PDF…
            </button>
          )}
          <button
            className="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await download(exportUrl(params));
                toast("Downloaded.");
                onClose();
              } catch (e) {
                toastError(e);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Preparing…" : "Download"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Export menu for one article. */
export function ArticleExport({ id }: { id: number }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const run = (fn: () => Promise<unknown> | void) => async () => {
    setOpen(false);
    try {
      await fn();
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="icon-btn" title="Export or save a copy" aria-label="Export" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        ⤓
      </button>
      {open && (
        <div className="menu" role="menu">
          <button role="menuitem" onClick={run(() => void window.open(`/api/export/items/${id}?format=html&view=1`, "_blank", "noopener"))}>
            Save as PDF…
          </button>
          <button role="menuitem" onClick={run(() => download(`/api/export/items/${id}?format=md`))}>
            Download as Markdown (.md)
          </button>
          <button role="menuitem" onClick={run(() => download(`/api/export/items/${id}?format=html`))}>
            Download as web page (.html)
          </button>
          <button
            role="menuitem"
            onClick={run(async () => {
              const res = await fetch(`/api/export/items/${id}?format=md`, { headers: { "x-requested-with": "rsslistener" } });
              if (!res.ok) throw new Error("Could not copy the article.");
              await navigator.clipboard.writeText(await res.text());
              toast("Copied as Markdown.");
            })}
          >
            Copy as Markdown
          </button>
        </div>
      )}
    </div>
  );
}

/** Export the subscription list, all or one folder. */
export function SubscriptionsExport({ folders, onClose }: { folders: string[]; onClose: () => void }) {
  useEscape(onClose);
  const [format, setFormat] = useState<"opml" | "csv">("opml");
  const [folder, setFolder] = useState("");
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-label="Export subscriptions" onClick={(e) => e.stopPropagation()}>
        <h2>Export subscriptions</h2>
        <fieldset className="choice-cards">
          <legend>File type</legend>
          <label className={`choice ${format === "opml" ? "on" : ""}`}>
            <input type="radio" name="sformat" checked={format === "opml"} onChange={() => setFormat("opml")} />
            <span>
              <strong>For another feed reader</strong> <span className="muted small">.opml</span>
            </span>
            <InfoTip>OPML is the standard file for moving subscriptions. Almost every feed reader can import it (Feedly, Inoreader, NetNewsWire, Miniflux…).</InfoTip>
          </label>
          <label className={`choice ${format === "csv" ? "on" : ""}`}>
            <input type="radio" name="sformat" checked={format === "csv"} onChange={() => setFormat("csv")} />
            <span>
              <strong>Spreadsheet</strong> <span className="muted small">.csv</span>
            </span>
            <InfoTip>A list with name, folder, address, status and the date of the last new article. Opens in Excel, Numbers or Google Sheets.</InfoTip>
          </label>
        </fieldset>
        <label>
          Folder
          <select value={folder} onChange={(e) => setFolder(e.target.value)}>
            <option value="">All subscriptions</option>
            {folders.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        {format === "opml" && <p className="muted small">Newsletters, uploads and items from other apps are not included, because other readers can't follow them.</p>}
        <div className="actions">
          <button onClick={onClose}>Cancel</button>
          <button
            className="primary"
            onClick={() =>
              download(`/api/export/subscriptions?${new URLSearchParams({ format, ...(folder ? { folder } : {}) })}`).then(() => {
                toast("Downloaded.");
                onClose();
              }, toastError)
            }
          >
            Download
          </button>
        </div>
      </div>
    </div>
  );
}
