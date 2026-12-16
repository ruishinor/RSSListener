// Typed API client. Every request sends X-Requested-With (the server's CSRF guard for
// cookie-authenticated mutations). Read/star/tag changes made offline go to an outbox
// in localStorage and are replayed when the connection returns.

export interface Settings {
  dedup?: "off" | "exact" | "near";
  aiChain?: string[];
  aiLocalOnly?: boolean;
  targetLang?: string;
  mediaProxy?: boolean;
  markReadOnScroll?: boolean;
  theme?: "system" | "light" | "dark";
  timezone?: string;
}

export interface Me {
  id: number;
  email: string;
  isAdmin: boolean;
  timezone: string;
  settings: Settings;
  inboundAddress: string;
  aiUsage: { inputTokens: number; outputTokens: number; budget: number };
  features: {
    browserRendering: boolean;
    websub: boolean;
    mediaProxy: string;
    ai: { providers: Array<{ id: string; name: string; api: string; model: string }>; transcription: boolean };
    bridges: { rsshub: boolean; rssBridge: boolean };
  };
}

export interface Enclosure {
  url: string;
  type?: string;
  length?: number;
  durationS?: number;
  proxiedUrl?: string;
}

export interface ItemSummary {
  id: number;
  sourceId: number;
  sourceTitle: string;
  sourceIcon: string | null;
  folder: string | null;
  title: string;
  url: string | null;
  author: string | null;
  summary: string | null;
  kind: string;
  lang: string | null;
  imageUrl: string | null;
  publishedAt: number;
  read: boolean;
  starred: boolean;
  hidden: boolean;
  hiddenReason: string | null;
  clusterId: number | null;
  related: number;
  dedupReason: string | null;
  enclosures: Enclosure[];
  tags: string[];
}

export interface ItemDetail extends ItemSummary {
  html: string;
  fullHtml: string | null;
  siteUrl: string | null;
  meta: Record<string, unknown>;
  categories: string[];
  wordCount: number;
  ingestedAt: number;
  relatedItems: Array<{ id: number; title: string; url: string | null; publishedAt: number; sourceTitle: string; duplicate: boolean; reason: string | null }>;
  enrichments: Array<{ task: string; content: string; provider: string; providerName?: string; model: string | null; created_at: number }>;
  matchedRules: Array<{ id: number; name: string }>;
}

export interface Subscription {
  id: number;
  sourceId: number;
  kind: string;
  title: string;
  sourceTitle: string;
  url: string;
  siteUrl: string | null;
  iconUrl: string | null;
  folder: string | null;
  options: { fullText?: boolean; dedup?: string; notify?: boolean };
  config: Record<string, unknown>;
  unread: number;
  private: boolean;
  pushUrl?: string;
  health: {
    status: string;
    tier: string;
    intervalS: number;
    lastFetchAt: number | null;
    lastSuccessAt: number | null;
    nextFetchAt: number | null;
    errorCount: number;
    lastError?: string | null;
    lastStatus?: number | null;
    websub?: string | null;
  };
}

export interface Counts {
  total: number;
  starred: number;
  sources: Record<string, number>;
  tags: Record<string, number>;
  rules: Record<string, number>;
}

export type RuleAction =
  | { type: "tag"; tag: string }
  | { type: "star" | "read" | "hide" | "email" | "push" | "fulltext" | "summarize" }
  | { type: "webhook"; webhookId?: number }
  | { type: "translate"; lang: string };

export interface Rule {
  id: number;
  name: string;
  kind: "filter" | "monitor";
  query: string;
  scope: "subscriptions" | "public";
  actions: RuleAction[];
  enabled: boolean;
  match_count: number;
  last_matched_at?: number | null;
}

export interface SourceOption {
  kind: string;
  url: string;
  title?: string;
  config?: Record<string, unknown>;
  note?: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

/** True when the request failed because we are offline (or the server is unreachable). */
export const isOfflineError = (e: unknown) => e instanceof TypeError || (e instanceof ApiError && e.status === 503 && e.message === "offline");

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const headers: Record<string, string> = { "x-requested-with": "rsslistener", accept: "application/json" };
  let body: BodyInit | undefined;
  if (opts.body instanceof FormData) body = opts.body;
  else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, { method: opts.method ?? (body ? "POST" : "GET"), headers, body, signal: opts.signal, credentials: "same-origin" });
  const type = res.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await res.json().catch(() => ({})) : await res.text();
  if (!res.ok) {
    const msg = typeof data === "object" && data && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, (data as { details?: unknown })?.details);
  }
  return data as T;
}

// ─── Offline outbox ─────────────────────────────────────────────────────────
interface OutboxEntry {
  path: string;
  body: unknown;
  at: number;
}
const OUTBOX = "rsslistener-outbox";

function readOutbox(): OutboxEntry[] {
  try {
    return JSON.parse(localStorage.getItem(OUTBOX) ?? "[]");
  } catch {
    return [];
  }
}

export function outboxSize(): number {
  return readOutbox().length;
}

/** POST an idempotent state change; queue it if we're offline. */
export async function mutate(path: string, body: unknown): Promise<"sent" | "queued"> {
  if (navigator.onLine) {
    try {
      await api(path, { body });
      return "sent";
    } catch (e) {
      if (!isOfflineError(e)) throw e;
    }
  }
  const box = readOutbox();
  box.push({ path, body, at: Date.now() });
  localStorage.setItem(OUTBOX, JSON.stringify(box.slice(-2000)));
  return "queued";
}

let flushing = false;
export async function flushOutbox(): Promise<number> {
  if (flushing || !navigator.onLine) return 0;
  flushing = true;
  let sent = 0;
  try {
    let box = readOutbox();
    while (box.length) {
      const [first] = box;
      try {
        await api(first.path, { body: first.body });
      } catch (e) {
        if (isOfflineError(e)) break;
        // Permanent failure (e.g. item deleted): drop it rather than retrying forever.
      }
      sent++;
      box = readOutbox().slice(1);
      localStorage.setItem(OUTBOX, JSON.stringify(box));
    }
  } finally {
    flushing = false;
  }
  return sent;
}

export function clearLocalData(): void {
  localStorage.removeItem(OUTBOX);
  navigator.serviceWorker?.controller?.postMessage({ type: "clear-user-data" });
}

// ─── helpers ────────────────────────────────────────────────────────────────
export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: new Date(ms).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric" });
}

export function formatDuration(s?: number): string {
  if (!s) return "";
  const h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

export function streamLabel(stream: string, subs: Subscription[], rules: Rule[]): string {
  if (stream === "all") return "All articles";
  if (stream === "unread") return "Unread";
  if (stream === "starred") return "Starred";
  const [k, v] = [stream.slice(0, stream.indexOf(":")), stream.slice(stream.indexOf(":") + 1)];
  if (k === "feed") return subs.find((s) => String(s.sourceId) === v)?.title ?? "Feed";
  if (k === "folder") return v;
  if (k === "tag") return `#${v}`;
  if (k === "rule") return rules.find((r) => String(r.id) === v)?.name ?? "Rule";
  if (k === "kind") return v[0].toUpperCase() + v.slice(1);
  return stream;
}
