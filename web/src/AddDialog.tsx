import { useEffect, useState } from "react";
import { api, type Me, type SourceOption } from "./api";
import { toast, toastError } from "./toast";
import { Hint, InfoTip } from "./InfoTip";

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

const MODE_INFO: Record<string, [string, string]> = {
  auto: ["finds new articles", "RSSListener looks at the page and finds its list of articles by itself. New articles show up like posts from a feed."],
  selectors: ["you pick the parts", "You tell RSSListener which parts of the page are the articles, titles and links. Use this when finding them by itself does not work."],
  change: ["alerts on changes", "RSSListener checks the page and tells you when its text changes, for example a price, a stock status or a job list."],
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
    ["save", "Save a page"],
    ["upload", "Upload files"],
    ["newsletter", "Newsletters"],
    ["push", "From other apps"],
    ["opml", "Move from another reader"],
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

const SELECTOR_LABELS: Record<string, string> = { item: "Each article", title: "Title", link: "Link", date: "Date", content: "Text" };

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
      if (!r.options.length) setError("Nothing to follow was found at that address. Check the address, or try the site's home page.");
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
      if (!sel.item) return toast("Please fill in “Each article”.", { kind: "error" });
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
          placeholder="Address of a website, feed, YouTube channel, podcast…"
          aria-label="Address"
          autoFocus
          inputMode="url"
        />
        <button className="primary" disabled={busy}>
          {busy ? "Looking…" : "Find"}
        </button>
      </form>
      <p className="muted small">
        <Hint text="What can I follow?">
          <p>Almost anything with an address: blogs and news sites, YouTube channels, podcasts, Reddit, GitHub, Mastodon, Bluesky, Telegram channels and more.</p>
          <p>Sites without a feed also work. RSSListener can find the list of articles on the page, or tell you when the page changes.</p>
          {me.features.bridges.rsshub || me.features.bridges.rssBridge ? <p>Some closed platforms are followed through a helper service set up on this server.</p> : null}
        </Hint>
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
              <Hint text="Same story from several sites">When several sites publish the same story, RSSListener can show it only once. The other copies are listed under “Also covered by”.</Hint>
              <select value={dedup} onChange={(e) => setDedup(e.target.value)}>
                <option value="">Use my default</option>
                <option value="near">Show once, even if worded a bit differently</option>
                <option value="exact">Show once only if exactly the same</option>
                <option value="off">Always show every copy</option>
              </select>
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={fullText} onChange={(e) => setFullText(e.target.checked)} />
            <Hint text="Get the whole article">Some sites only share the first lines of each article. With this on, RSSListener downloads the full text from the website for you.</Hint>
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
                      {mode && o.kind === "webpage" ? ` · ${MODE_INFO[mode]?.[0] ?? mode}` : ""}
                    </span>
                    {mode && o.kind === "webpage" && MODE_INFO[mode] && <InfoTip>{MODE_INFO[mode][1]}</InfoTip>}
                    <div className="muted small ellipsis">{o.url}</div>
                    {o.note && <div className="muted small">{o.note}</div>}
                    {o.kind === "webpage" && mode === "selectors" && (
                      <div className="grid2 tight">
                        <p className="span2 muted small">
                          <Hint text="How to fill this in">
                            <p>Each box takes a CSS selector: a short code that points at a part of the page, like <code>article</code> or <code>.post h2</code>.</p>
                            <p>To find one: right-click the part in your browser, choose “Inspect”, and look at its tag and class name.</p>
                            <p>Only “Each article” is needed. The others are found inside each article. Add <code>@href</code> to read a link address.</p>
                          </Hint>
                        </p>
                        {(Object.keys(selectors) as Array<keyof typeof selectors>).map((k) => (
                          <label key={k}>
                            {SELECTOR_LABELS[k]}
                            <input value={selectors[k]} onChange={(e) => setSelectors({ ...selectors, [k]: e.target.value })} placeholder={k === "item" ? "article.post" : k === "link" ? "a@href" : ""} />
                          </label>
                        ))}
                      </div>
                    )}
                    {o.kind === "webpage" && mode === "change" && (
                      <div className="grid2 tight">
                        <label>
                          <Hint text="Watch only this part (optional)">A CSS selector for the part of the page to watch, like <code>#price</code>. Leave it empty to watch the whole page.</Hint>
                          <input value={change.changeSelector} onChange={(e) => setChange({ ...change, changeSelector: e.target.value })} placeholder="#price" />
                        </label>
                        <label>
                          <Hint text="Ignore small changes">Only tell me when at least this many characters change. This helps with pages that change a little all the time.</Hint>
                          <input type="number" min={0} value={change.minChange} onChange={(e) => setChange({ ...change, minChange: e.target.value })} placeholder="1" />
                        </label>
                        <label className="span2">
                          <Hint text="Ignore lines like these (optional)">
                            <p>One pattern per line. Lines that match are not counted as changes, for example a clock or a visitor counter.</p>
                            <p>Patterns are regular expressions: <code>\d+</code> means “any number”.</p>
                          </Hint>
                          <textarea rows={2} value={change.ignore} onChange={(e) => setChange({ ...change, ignore: e.target.value })} placeholder={"Updated \\d+ minutes ago"} />
                        </label>
                      </div>
                    )}
                    {o.kind === "webpage" && me.features.browserRendering && (
                      <label className="check small">
                        <input type="checkbox" checked={change.render} onChange={(e) => setChange({ ...change, render: e.target.checked })} />
                        <Hint text="Open the page in a real browser (slower)">Some sites only show their content after running scripts. Turn this on if the page looks empty or is missing parts. RSSListener first tries the hidden data many sites include for search engines, and only opens a browser when that is not enough, because a browser takes more time and server power.</Hint>
                      </label>
                    )}
                    {o.kind === "webpage" && mode === "change" && change.render && (
                      <label className="check small">
                        <input type="checkbox" checked={change.visual} onChange={(e) => setChange({ ...change, visual: e.target.checked })} />
                        <Hint text="Also compare how the page looks">RSSListener takes a picture of the page each time and tells you when it looks different, even if the text is the same.</Hint>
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
      <p>
        Save an article to read later.
        <InfoTip>
          <p>RSSListener keeps a clean copy of the article, so you can still read it if the page changes or is deleted.</p>
          <p>On a phone: install RSSListener (“Add to Home Screen”), then use your phone's Share button in any app and pick RSSListener.</p>
        </InfoTip>
      </p>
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
        {busy ? "Working…" : "Drop files here, or click to choose them"}
      </label>
      <label className="check">
        <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
        <Hint text="Keep the original file">Normally RSSListener keeps only the text from the file and deletes the file itself. Turn this on to keep the file too, so you can download it again.</Hint>
      </label>
      <p className="muted small">
        <Hint text="Which files work?">PDF documents, saved emails (.eml), web pages (.html), Markdown and text files, and feed files. A subscription list (.opml) from another reader is imported as subscriptions.</Hint>
      </p>
    </div>
  );
}

function Newsletter({ me }: { me: Me }) {
  return (
    <div className="tab-body">
      <p>
        Sign up for newsletters with this private email address. They arrive here instead of your inbox.
        <InfoTip>
          <p>Each sender gets its own place in the “Newsletters” folder.</p>
          <p>To sort into a folder, add “+folder name” before the @. For example <code>{me.inboundAddress.replace("@", "+tech@")}</code> goes into a folder called “tech”.</p>
          <p>Hidden trackers are removed and links are cleaned. Unsubscribe links still work.</p>
        </InfoTip>
      </p>
      <CopyField value={me.inboundAddress} />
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
      <p>
        Get a private address that other apps can send messages to. They show up here like articles.
        <InfoTip>
          <p>Works with automation tools (Zapier, IFTTT, n8n, Make), your own scripts, server alerts and build tools.</p>
          <p>For developers: send an HTTP POST with a feed (RSS, Atom, JSON Feed) or simple JSON like <code>{`{"title":"…","url":"…","body":"…"}`}</code>. This is often called a “webhook”.</p>
        </InfoTip>
      </p>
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
          <button className="primary">Create address</button>
        </div>
      )}
    </form>
  );
}

function Opml({ onDone }: { onDone: (s?: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="tab-body">
      <p>
        Bring your subscriptions from another reader. Your folders are kept.
        <InfoTip>
          <p>In your old reader (Inoreader, Feedly, Miniflux, FreshRSS, NetNewsWire…), look for “Export” or “OPML”. You get a file that ends in .opml or .xml. Choose that file here.</p>
          <p>OPML is the standard file format for a list of subscriptions.</p>
        </InfoTip>
      </p>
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
