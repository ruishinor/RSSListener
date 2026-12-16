import { useCallback, useEffect, useState } from "react";
import { api, clearLocalData, timeAgo, type Me, type Settings } from "./api";
import { CopyField } from "./AddDialog";
import { Hint, InfoTip } from "./InfoTip";
import { disablePush, enablePush, pushState, type PushState } from "./push";
import { toast, toastError } from "./toast";

const TABS: Array<[string, string]> = [
  ["general", "General"],
  ["device", "This device"],
  ["ai", "AI"],
  ["outputs", "Output feeds"],
  ["webhooks", "Webhooks"],
  ["digests", "Digests"],
  ["apps", "Apps & API"],
  ["data", "Your data"],
];

export function SettingsView({ me, tab, onTab, onMe, onSignOut }: { me: Me; tab: string; onTab: (t: string) => void; onMe: (m: Me) => void; onSignOut: () => void }) {
  const save = async (patch: Settings) => {
    try {
      const settings = await api<Settings>("/api/me/settings", { method: "PATCH", body: patch });
      onMe({ ...me, settings });
    } catch (e) {
      toastError(e);
    }
  };
  const tabs = me.isAdmin ? [...TABS, ["admin", "Server"] as [string, string]] : TABS;
  return (
    <section className="page settings">
      <div className="page-header">
        <h2>Settings</h2>
      </div>
      <div className="tabs" role="tablist">
        {tabs.map(([t, label]) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => onTab(t)}>
            {label}
          </button>
        ))}
      </div>
      <div className="tab-body">
        {tab === "general" && <General me={me} save={save} />}
        {tab === "device" && <Device />}
        {tab === "ai" && <Ai me={me} save={save} />}
        {tab === "outputs" && <Outputs />}
        {tab === "webhooks" && <Webhooks />}
        {tab === "digests" && <Digests me={me} />}
        {tab === "apps" && <Apps me={me} />}
        {tab === "data" && <Data me={me} onSignOut={onSignOut} />}
        {tab === "admin" && me.isAdmin && <Admin />}
      </div>
    </section>
  );
}

function General({ me, save }: { me: Me; save: (p: Settings) => void }) {
  const s = me.settings;
  return (
    <div className="form-grid">
      <label>
        Theme
        <select value={s.theme ?? "system"} onChange={(e) => save({ theme: e.target.value as Settings["theme"] })}>
          <option value="system">Match system</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
      <label>
        Duplicate stories
        <select value={s.dedup ?? "near"} onChange={(e) => save({ dedup: e.target.value as Settings["dedup"] })}>
          <option value="near">Hide copies and near-copies (recommended)</option>
          <option value="exact">Hide exact copies only</option>
          <option value="off">Show everything</option>
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={s.mediaProxy ?? me.features.mediaProxy !== "off"} onChange={(e) => save({ mediaProxy: e.target.checked })} /> Load images and media through this server (hides your IP
        address from publishers and trackers)
      </label>
      <label className="check">
        <input type="checkbox" checked={!!s.markReadOnScroll} onChange={(e) => save({ markReadOnScroll: e.target.checked })} /> Mark articles as read when scrolled past
      </label>
      <label>
        Time zone
        <input defaultValue={s.timezone ?? me.timezone} onBlur={(e) => e.target.value !== (s.timezone ?? me.timezone) && save({ timezone: e.target.value })} placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} />
      </label>
      <ChangePassword />
    </div>
  );
}

function ChangePassword() {
  return (
    <form
      className="subform"
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        try {
          await api("/api/me/password", { body: { current: f.get("current"), password: f.get("password") } });
          toast("Password changed.");
          e.currentTarget.reset();
        } catch (err) {
          toastError(err);
        }
      }}
    >
      <h4>Change password</h4>
      <input name="current" type="password" placeholder="Current password" autoComplete="current-password" required />
      <input name="password" type="password" placeholder="New password (8+ characters)" autoComplete="new-password" minLength={8} required />
      <button>Change</button>
    </form>
  );
}

interface InstallPrompt extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: string }>;
}
let deferredInstall: InstallPrompt | null = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstall = e as InstallPrompt;
});

function Device() {
  const [push, setPush] = useState<PushState>("unsupported");
  const [offline, setOffline] = useState(localStorage.getItem("reader-offline") !== "0");
  const [canInstall, setCanInstall] = useState(!!deferredInstall);
  const standalone = matchMedia("(display-mode: standalone)").matches;
  const refresh = useCallback(() => void pushState().then(setPush), []);
  useEffect(refresh, [refresh]);
  useEffect(() => {
    const on = () => setCanInstall(true);
    window.addEventListener("beforeinstallprompt", on);
    return () => window.removeEventListener("beforeinstallprompt", on);
  }, []);
  const [usage, setUsage] = useState<string | null>(null);
  useEffect(() => {
    navigator.storage
      ?.estimate?.()
      .then((e) => setUsage(`${((e.usage ?? 0) / 1e6).toFixed(1)} MB used for offline reading`))
      .catch(() => {});
  }, []);

  return (
    <div className="form-grid">
      <div className="subform">
        <h4>Install</h4>
        {standalone ? (
          <p className="muted">Reader is installed on this device.</p>
        ) : canInstall ? (
          <button
            className="primary"
            onClick={async () => {
              await deferredInstall?.prompt();
              deferredInstall = null;
              setCanInstall(false);
            }}
          >
            Install Reader as an app
          </button>
        ) : (
          <p className="muted">Use your browser's “Install app” or “Add to Home Screen” option. Once installed, Reader appears in the system Share menu, so you can send links and files to it.</p>
        )}
      </div>
      <div className="subform">
        <h4>Notifications</h4>
        {push === "unsupported" && <p className="muted">This browser doesn't support push notifications{location.protocol !== "https:" ? " (they need HTTPS)" : ""}.</p>}
        {push === "denied" && <p className="muted">Notifications are blocked for this site in your browser settings.</p>}
        {push === "unconfigured" && <p className="muted">Push notifications aren't configured on this server.</p>}
        {push === "off" && (
          <button
            onClick={async () => {
              try {
                await enablePush();
                toast("Notifications enabled. Add “Push notification” to a rule or monitor to receive alerts.");
              } catch (e) {
                toastError(e);
              }
              refresh();
            }}
          >
            Enable notifications on this device
          </button>
        )}
        {push === "on" && (
          <>
            <p className="muted">This device receives alerts from rules and monitors with the “Push notification” action.</p>
            <div className="row-actions">
              <button onClick={() => api("/api/push/test", { body: {} }).then(() => toast("Test sent."), toastError)}>Send a test</button>
              <button onClick={() => disablePush().then(refresh, toastError)}>Turn off</button>
            </div>
          </>
        )}
      </div>
      <div className="subform">
        <h4>Offline reading</h4>
        <label className="check">
          <input
            type="checkbox"
            checked={offline}
            onChange={(e) => {
              setOffline(e.target.checked);
              localStorage.setItem("reader-offline", e.target.checked ? "1" : "0");
            }}
          />{" "}
          Keep recent unread articles available offline (skipped when data saver is on)
        </label>
        {usage && <p className="muted small">{usage}</p>}
        <button
          onClick={() => {
            clearLocalData();
            toast("Offline copies cleared.");
          }}
        >
          Clear offline copies
        </button>
      </div>
    </div>
  );
}

interface Credential {
  id: number;
  provider: string;
  name: string;
  baseUrl: string | null;
  model: string | null;
  hasKey: boolean;
  local: boolean;
}

type ProviderView = { id: string; name: string; local: boolean; userKey: boolean };

const KEY_TYPES: Record<string, { label: string; url: boolean; urlHint: string; model: string; keyRequired: boolean }> = {
  "openai-compatible": { label: "OpenAI-compatible API (works with most AI services)", url: true, urlHint: "https://api.example.com/v1  or  http://localhost:11434/v1", model: "model name", keyRequired: false },
  anthropic: { label: "Anthropic API (Claude)", url: false, urlHint: "", model: "claude-opus-5-5", keyRequired: true },
  whisper: { label: "Speech-to-text (for podcast and video transcripts)", url: true, urlHint: "https://api.example.com/v1", model: "whisper-1", keyRequired: false },
};

function Ai({ me, save }: { me: Me; save: (p: Settings) => void }) {
  const [creds, setCreds] = useState<Credential[]>([]);
  const [providers, setProviders] = useState<{ chain: ProviderView[]; available: ProviderView[] }>({ chain: [], available: [] });
  const [provider, setProvider] = useState("openai-compatible");
  const load = useCallback(async () => {
    try {
      const [c, p] = await Promise.all([api<Credential[]>("/api/ai/credentials"), api<typeof providers>("/api/ai/providers")]);
      setCreds(c);
      setProviders(p);
    } catch (e) {
      toastError(e);
    }
  }, []);
  useEffect(() => void load(), [load, me.settings.aiChain, me.settings.aiLocalOnly]);

  const available = providers.available;
  const current = me.settings.aiChain ?? providers.chain.filter((p) => p.id !== "extractive").map((p) => p.id);
  const setOrder = (ids: string[]) => save({ aiChain: ids });
  const used = me.aiUsage.inputTokens + me.aiUsage.outputTokens;
  const kind = KEY_TYPES[provider];

  return (
    <div className="form-grid">
      <div className="subform">
        <h4>
          Which AI to use
          <InfoTip>
            <p>Summaries, translations, transcripts and digests use the first AI in this list. If it fails, the next one is tried.</p>
            <p>The last step is always the built-in summary. It picks the most important sentences from the article, so you get a summary even with no AI set up.</p>
            <p>The article text is sent to the AI you choose. An AI that runs on your own computer or network keeps the text private.</p>
          </InfoTip>
        </h4>
        <ol className="chain">
          {current.map((id, i) => {
            const p = available.find((a) => a.id === id);
            return (
              <li key={id}>
                <span>{p?.name ?? id}</span>
                {p?.local && <span className="pill">on your network</span>}
                {p?.userKey && <span className="pill">your key</span>}
                <span className="spacer" />
                <button className="icon-btn" disabled={i === 0} onClick={() => setOrder(current.map((x, j) => (j === i - 1 ? id : j === i ? current[i - 1] : x)))} aria-label="Move up">
                  ↑
                </button>
                <button className="icon-btn" onClick={() => setOrder(current.filter((x) => x !== id))} aria-label="Remove">
                  ✕
                </button>
              </li>
            );
          })}
          <li className="muted">Built-in summary (always available)</li>
        </ol>
        {available.some((a) => !current.includes(a.id)) && (
          <select value="" onChange={(e) => e.target.value && setOrder([...current, e.target.value])} aria-label="Add an AI">
            <option value="">+ Add an AI…</option>
            {available
              .filter((a) => !current.includes(a.id))
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.userKey ? " (your key)" : " (from this server)"}
                </option>
              ))}
          </select>
        )}
        {!available.length && <p className="muted small">No AI is set up yet. You can add your own below.</p>}
        <label className="check">
          <input type="checkbox" checked={!!me.settings.aiLocalOnly} onChange={(e) => save({ aiLocalOnly: e.target.checked })} />
          <Hint text="Only use AI on my own network">Text is never sent to an outside AI service. Only AI running on your computer or local network (for example Ollama or LM Studio) is used.</Hint>
        </label>
        <p className="muted small">
          <Hint text={`Used this month: ${used.toLocaleString()} of ${me.aiUsage.budget.toLocaleString()} tokens`}>
            Tokens are small pieces of text (about ¾ of a word). This counts only AI paid for by the server. Your own keys and AI on your network are not counted.
          </Hint>
        </p>
      </div>

      <div className="subform">
        <h4>
          Your own AI keys
          <InfoTip>
            <p>Add any AI service you have an account with. Most services (OpenAI, Mistral, Groq, OpenRouter, Google, and local apps like Ollama or LM Studio) use the "OpenAI-compatible" type. Claude uses the "Anthropic API" type.</p>
            <p>Keys are stored encrypted and are never shown again. Use costs are billed to your own account with that service.</p>
          </InfoTip>
        </h4>
        <ul className="plain">
          {creds.map((c) => (
            <li key={c.id}>
              <strong>{c.name || c.provider}</strong> <span className="pill">{c.provider === "anthropic" ? "Anthropic API" : c.provider === "whisper" ? "speech-to-text" : "OpenAI-compatible"}</span>{" "}
              {c.local && <span className="pill">on your network</span>}{" "}
              <span className="muted small">
                {c.model ?? ""} {c.baseUrl ?? ""} {c.hasKey ? "· key saved" : ""}
              </span>{" "}
              <button className="link danger" onClick={() => api(`/api/ai/credentials/${c.id}`, { method: "DELETE" }).then(load, toastError)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
        <form
          className="grid2"
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const f = new FormData(form);
            const body = Object.fromEntries([...f.entries()].filter(([, v]) => String(v).trim()));
            try {
              await api("/api/ai/credentials", { body: { ...body, provider } });
              form.reset();
              toast("Saved. Your key is stored encrypted.");
              void load();
            } catch (err) {
              toastError(err);
            }
          }}
        >
          <label className="span2">
            Type
            <select value={provider} onChange={(e) => setProvider(e.target.value)}>
              {Object.entries(KEY_TYPES).map(([v, k]) => (
                <option key={v} value={v}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Name
            <input name="name" placeholder="For example: My OpenRouter" />
          </label>
          <label>
            <Hint text="Model">The exact model name from your AI service, for example {kind.model === "model name" ? "gpt-4.1-mini, mistral-small or llama3.1" : kind.model}.</Hint>
            <input name="model" placeholder={kind.model} required={provider === "openai-compatible"} />
          </label>
          {kind.url && (
            <label className="span2">
              <Hint text="Address (URL)">The API address from your AI service's documentation. It usually ends in /v1. For Ollama on your computer: http://localhost:11434/v1</Hint>
              <input name="baseUrl" type="url" placeholder={kind.urlHint} required />
            </label>
          )}
          <label className="span2">
            <Hint text={`API key${kind.keyRequired ? "" : " (not needed for AI on your own computer)"}`}>A secret code from your AI service's website, usually under "API keys".</Hint>
            <input name="apiKey" type="password" autoComplete="off" required={kind.keyRequired} />
          </label>
          <button className="primary">Add</button>
        </form>
      </div>
    </div>
  );
}

interface Output {
  id: number;
  name: string;
  stream: string | null;
  query: string | null;
  mode: string;
  urls: { rss: string; atom: string; json: string };
}

function Outputs() {
  const [list, setList] = useState<Output[]>([]);
  const load = useCallback(() => void api<Output[]>("/api/outputs").then(setList, toastError), []);
  useEffect(load, [load]);
  return (
    <div className="form-grid">
      <p className="muted">Publish any stream or search as a feed (RSS, Atom or JSON Feed) for other apps, colleagues or automation. The address is secret: anyone who has it can read the feed.</p>
      <ul className="cards">
        {list.map((o) => (
          <li key={o.id} className="card">
            <div className="card-head">
              <strong>{o.name}</strong>
              <span className="pill">{o.mode}</span>
              <span className="muted small">{[o.stream, o.query].filter(Boolean).join(" · ")}</span>
              <span className="spacer" />
              <button className="link danger" onClick={() => api(`/api/outputs/${o.id}`, { method: "DELETE" }).then(load, toastError)}>
                Delete
              </button>
            </div>
            <CopyField value={o.urls.rss} />
            <div className="muted small">
              Also: <a href={o.urls.atom}>Atom</a> · <a href={o.urls.json}>JSON Feed</a>
            </div>
          </li>
        ))}
      </ul>
      <form
        className="grid2"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<string, string>;
          try {
            await api("/api/outputs", { body: { name: f.name, stream: f.stream || undefined, query: f.query || undefined, mode: f.mode } });
            e.currentTarget.reset();
            load();
          } catch (err) {
            toastError(err);
          }
        }}
      >
        <label>
          Name
          <input name="name" required placeholder="Team reading list" />
        </label>
        <label>
          Stream
          <input name="stream" placeholder="tag:share or folder:Tech" />
        </label>
        <label>
          Search (optional)
          <input name="query" placeholder="kubernetes -jobs" />
        </label>
        <label>
          Content
          <select name="mode" defaultValue="excerpt">
            <option value="excerpt">Excerpts with links (respects publishers)</option>
            <option value="full">Full text</option>
          </select>
        </label>
        <button className="primary">Create feed</button>
      </form>
    </div>
  );
}

interface Hook {
  id: number;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  failureCount: number;
  lastStatus: number | null;
  lastDeliveryAt: number | null;
}

function Webhooks() {
  const [list, setList] = useState<Hook[]>([]);
  const [secret, setSecret] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<Record<number, Array<{ id: number; event: string; status: string; response_code: number | null; attempts: number; created_at: number; last_error: string | null }>>>({});
  const load = useCallback(() => void api<Hook[]>("/api/webhooks").then(setList, toastError), []);
  useEffect(load, [load]);
  return (
    <div className="form-grid">
      <p className="muted">
        Send events to Slack, Discord, n8n, Zapier, Home Assistant or your own code. Requests are signed (Standard Webhooks: <code>webhook-id</code>, <code>webhook-timestamp</code>,{" "}
        <code>webhook-signature</code>) and retried with backoff.
      </p>
      {secret && (
        <div className="notice">
          <p>
            <strong>Signing secret</strong>: copy it now, it won't be shown again.
          </p>
          <CopyField value={secret} />
        </div>
      )}
      <ul className="cards">
        {list.map((h) => (
          <li key={h.id} className={`card ${h.enabled ? "" : "disabled"}`}>
            <div className="card-head">
              <strong>{h.name || "Webhook"}</strong>
              <span className="muted small ellipsis">{h.url}</span>
              <span className="spacer" />
              <label className="toggle">
                <input type="checkbox" checked={h.enabled} onChange={() => api(`/api/webhooks/${h.id}`, { method: "PATCH", body: { enabled: !h.enabled } }).then(load, toastError)} /> On
              </label>
            </div>
            <div className="muted small">
              {h.events.length ? h.events.join(", ") : "all events"}
              {h.lastDeliveryAt ? ` · last ${timeAgo(h.lastDeliveryAt)} ago (HTTP ${h.lastStatus ?? "error"})` : ""}
              {h.failureCount ? ` · ${h.failureCount} failures in a row` : ""}
            </div>
            <div className="card-actions">
              <button onClick={() => api(`/api/webhooks/${h.id}/test`, { body: {} }).then(() => toast("Test queued."), toastError)}>Send test</button>
              <button onClick={() => api<(typeof deliveries)[number]>(`/api/webhooks/${h.id}/deliveries`).then((d) => setDeliveries({ ...deliveries, [h.id]: d }), toastError)}>Recent deliveries</button>
              <button className="danger" onClick={() => confirm("Delete this webhook?") && api(`/api/webhooks/${h.id}`, { method: "DELETE" }).then(load, toastError)}>
                Delete
              </button>
            </div>
            {deliveries[h.id] && (
              <table className="table small">
                <tbody>
                  {deliveries[h.id].map((d) => (
                    <tr key={d.id}>
                      <td>{timeAgo(d.created_at)}</td>
                      <td>{d.event}</td>
                      <td>{d.status}</td>
                      <td>{d.response_code ?? d.last_error ?? ""}</td>
                      <td>{d.attempts} tries</td>
                    </tr>
                  ))}
                  {!deliveries[h.id].length && (
                    <tr>
                      <td className="muted">No deliveries yet.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </li>
        ))}
      </ul>
      <form
        className="grid2"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const events = f.getAll("events").map(String);
          try {
            const r = await api<{ secret: string }>("/api/webhooks", { body: { name: f.get("name"), url: f.get("url"), events: events.length ? events : undefined } });
            setSecret(r.secret);
            e.currentTarget.reset();
            load();
          } catch (err) {
            toastError(err);
          }
        }}
      >
        <label>
          Name
          <input name="name" placeholder="Slack #news" />
        </label>
        <label>
          URL
          <input name="url" type="url" required placeholder="https://hooks.example.com/…" />
        </label>
        <fieldset className="span2">
          <legend>Events</legend>
          {["rule.matched", "item.new", "digest.ready"].map((ev) => (
            <label key={ev} className="check inline">
              <input type="checkbox" name="events" value={ev} defaultChecked={ev === "rule.matched"} /> {ev}
            </label>
          ))}
        </fieldset>
        <button className="primary">Add webhook</button>
      </form>
    </div>
  );
}

interface Digest {
  id: number;
  name: string;
  cron: string;
  timezone: string;
  stream: string;
  query: string;
  email: string | null;
  ai: number;
  last_sent_at: number | null;
  next_run_at: number | null;
}

const CRON_PRESETS: Array<[string, string]> = [
  ["37 6 * * *", "Every morning"],
  ["37 6 * * 1-5", "Weekday mornings"],
  ["7 17 * * *", "Every evening"],
  ["37 7 * * 1", "Monday mornings"],
];

function Digests({ me }: { me: Me }) {
  const [list, setList] = useState<Digest[]>([]);
  const [cron, setCron] = useState(CRON_PRESETS[0][0]);
  const load = useCallback(() => void api<Digest[]>("/api/digests").then(setList, toastError), []);
  useEffect(load, [load]);
  return (
    <div className="form-grid">
      <p className="muted">Get a scheduled email with what's new in a stream or search, optionally with an AI overview that groups the same story from different sources.</p>
      <ul className="cards">
        {list.map((d) => (
          <li key={d.id} className="card">
            <div className="card-head">
              <strong>{d.name}</strong>
              <span className="pill">{CRON_PRESETS.find(([c]) => c === d.cron)?.[1] ?? d.cron}</span>
              {d.ai ? <span className="pill">AI overview</span> : null}
              <span className="spacer" />
              <button onClick={() => api(`/api/digests/${d.id}/send`, { body: {} }).then(() => (toast("Sent."), load()), toastError)}>Send now</button>
              <button className="link danger" onClick={() => api(`/api/digests/${d.id}`, { method: "DELETE" }).then(load, toastError)}>
                Delete
              </button>
            </div>
            <div className="muted small">
              {[d.stream, d.query].filter(Boolean).join(" · ") || "all"} → {d.email ?? me.email} · {d.timezone}
              {d.next_run_at ? ` · next ${new Date(d.next_run_at).toLocaleString()}` : ""}
            </div>
          </li>
        ))}
      </ul>
      <form
        className="grid2"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<string, string>;
          try {
            await api("/api/digests", {
              body: { name: f.name, cron, timezone: f.timezone || undefined, stream: f.stream || undefined, query: f.query || undefined, email: f.email || undefined, ai: f.ai === "on" },
            });
            e.currentTarget.reset();
            load();
          } catch (err) {
            toastError(err);
          }
        }}
      >
        <label>
          Name
          <input name="name" required placeholder="Morning briefing" />
        </label>
        <label>
          When
          <select value={CRON_PRESETS.some(([c]) => c === cron) ? cron : "custom"} onChange={(e) => setCron(e.target.value === "custom" ? "0 9 * * *" : e.target.value)}>
            {CRON_PRESETS.map(([c, l]) => (
              <option key={c} value={c}>
                {l}
              </option>
            ))}
            <option value="custom">Custom (cron)</option>
          </select>
        </label>
        {!CRON_PRESETS.some(([c]) => c === cron) && (
          <label>
            Cron expression
            <input value={cron} onChange={(e) => setCron(e.target.value)} />
          </label>
        )}
        <label>
          Time zone
          <input name="timezone" defaultValue={me.settings.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} />
        </label>
        <label>
          Stream
          <input name="stream" placeholder="all, folder:News, tag:work" />
        </label>
        <label>
          Search (optional)
          <input name="query" placeholder="climate OR energy" />
        </label>
        <label>
          Send to
          <input name="email" type="email" placeholder={me.email} />
        </label>
        <label className="check">
          <input type="checkbox" name="ai" /> Add an AI overview
        </label>
        <button className="primary">Create digest</button>
      </form>
    </div>
  );
}

function Apps({ me }: { me: Me }) {
  const [tokens, setTokens] = useState<Array<{ id: number; name: string; kind: string; created_at: number; last_used_at: number | null }>>([]);
  const [fresh, setFresh] = useState<string | null>(null);
  const load = useCallback(() => void api<typeof tokens>("/api/tokens").then(setTokens, toastError), []);
  useEffect(load, [load]);
  return (
    <div className="form-grid">
      <div className="subform">
        <h4>Mobile and desktop reader apps</h4>
        <p className="muted">
          Apps that support the Google Reader API (Reeder, NetNewsWire, ReadKit, FeedMe, Read You, FluentReader…) can sync with Reader. Choose “FreshRSS” or “Google Reader API” in the app, use this server
          address and your email and password:
        </p>
        <CopyField value={location.origin} />
      </div>
      <div className="subform">
        <h4>API tokens</h4>
        <p className="muted">
          For scripts and integrations. Send as <code>Authorization: Bearer …</code> to <code>{location.origin}/api/…</code>.
        </p>
        {fresh && (
          <div className="notice">
            <p>Copy this token now; it won't be shown again.</p>
            <CopyField value={fresh} />
          </div>
        )}
        <ul className="plain">
          {tokens.map((t) => (
            <li key={t.id}>
              <strong>{t.name}</strong> <span className="pill">{t.kind}</span>{" "}
              <span className="muted small">
                created {timeAgo(t.created_at)} ago{t.last_used_at ? `, used ${timeAgo(t.last_used_at)} ago` : ", never used"}
              </span>{" "}
              <button className="link danger" onClick={() => api(`/api/tokens/${t.id}`, { method: "DELETE" }).then(load, toastError)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
        <form
          className="row-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const name = String(new FormData(e.currentTarget).get("name"));
            try {
              const r = await api<{ token: string }>("/api/tokens", { body: { name } });
              setFresh(r.token);
              e.currentTarget.reset();
              load();
            } catch (err) {
              toastError(err);
            }
          }}
        >
          <input name="name" required placeholder="Token name" />
          <button>Create token</button>
        </form>
      </div>
      <div className="subform">
        <h4>Newsletter address</h4>
        <CopyField value={me.inboundAddress} />
      </div>
    </div>
  );
}

function Data({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  return (
    <div className="form-grid">
      <div className="subform">
        <h4>Export</h4>
        <p className="muted">Take your data anywhere.</p>
        <div className="row-actions">
          <a className="button" href="/api/opml/export" download>
            Subscriptions (OPML)
          </a>
          <a className="button" href="/api/me/export" download>
            Everything (JSON)
          </a>
        </div>
      </div>
      <div className="subform">
        <h4>What is kept</h4>
        <p className="muted">
          Read articles are removed after a while; starred and tagged articles are kept until you remove them. Uploaded files are processed and, unless you choose to keep them, the original is deleted right
          after its text is extracted.
        </p>
      </div>
      <form
        className="subform danger-zone"
        onSubmit={async (e) => {
          e.preventDefault();
          const password = String(new FormData(e.currentTarget).get("password"));
          if (!confirm(`Permanently delete the account ${me.email} and all of its data? This cannot be undone.`)) return;
          try {
            await api("/api/me", { method: "DELETE", body: { password } });
            clearLocalData();
            onSignOut();
          } catch (err) {
            toastError(err);
          }
        }}
      >
        <h4>Delete account</h4>
        <input name="password" type="password" placeholder="Confirm with your password" autoComplete="current-password" required />
        <button className="danger">Delete my account</button>
      </form>
    </div>
  );
}

function Admin() {
  const [stats, setStats] = useState<Record<string, unknown> | null>(null);
  const [blocked, setBlocked] = useState<Array<{ id: number; pattern: string; reason: string | null; created_at: number }>>([]);
  const load = useCallback(() => {
    void api<Record<string, unknown>>("/api/admin/stats").then(setStats, toastError);
    void api<typeof blocked>("/api/admin/blocklist").then(setBlocked, toastError);
  }, []);
  useEffect(load, [load]);
  return (
    <div className="form-grid">
      <div className="subform">
        <h4>Server</h4>
        <pre className="code">{stats ? JSON.stringify(stats, null, 2) : "…"}</pre>
        <button onClick={() => api<Record<string, number>>("/api/admin/retention", { body: {} }).then((r) => toast(`Retention ran: ${JSON.stringify(r)}`), toastError)}>Run retention now</button>
      </div>
      <div className="subform">
        <h4>Blocklist and takedowns</h4>
        <p className="muted">Blocks a domain or URL prefix for everyone: matching sources stop updating and their stored articles are removed.</p>
        <ul className="plain">
          {blocked.map((b) => (
            <li key={b.id}>
              <code>{b.pattern}</code> <span className="muted small">{b.reason}</span>{" "}
              <button className="link" onClick={() => api(`/api/admin/blocklist/${b.id}`, { method: "DELETE" }).then(load, toastError)}>
                Unblock
              </button>
            </li>
          ))}
        </ul>
        <form
          className="row-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            if (!confirm(`Block ${f.get("pattern")} and delete matching content?`)) return;
            try {
              const r = await api<{ sources: number; items: number }>("/api/admin/blocklist", { body: { pattern: f.get("pattern"), reason: f.get("reason") || undefined } });
              toast(`Blocked: ${r.sources} sources, ${r.items} articles removed.`);
              e.currentTarget.reset();
              load();
            } catch (err) {
              toastError(err);
            }
          }}
        >
          <input name="pattern" required placeholder="example.com" />
          <input name="reason" placeholder="Reason (e.g. DMCA notice #123)" />
          <button className="danger">Block</button>
        </form>
      </div>
    </div>
  );
}
