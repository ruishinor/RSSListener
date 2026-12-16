import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}
function envInt(name: string, fallback: number): number {
  const v = env(name);
  if (v === undefined) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}
function envBool(name: string, fallback: boolean): boolean {
  const v = env(name);
  if (v === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export type MediaProxyMode = "off" | "http-only" | "all";
export type Role = "api" | "worker" | "scheduler" | "smtp";

export interface Config {
  env: "development" | "production" | "test";
  dataDir: string;
  dbPath: string;
  host: string;
  port: number;
  publicUrl: string;
  /** True when PUBLIC_URL was set explicitly (needed for WebSub callbacks). */
  publicUrlConfigured: boolean;
  secretKey: Buffer;
  roles: Set<Role>;
  registration: "open" | "closed";
  fetch: {
    userAgent: string;
    timeoutMs: number;
    maxBytes: number;
    allowPrivateNetworks: boolean;
    perHostConcurrency: number;
  };
  workers: { concurrency: number; pollMs: number };
  scheduler: { tickMs: number; batch: number };
  email: {
    smtpInboundPort: number;
    smtpInboundHost: string;
    inboundDomain: string;
    inboundHttpSecret?: string;
    maxMessageBytes: number;
    /** Outbound mail: "file" (writes .eml to data/outbox), or an smtp(s):// URL. */
    outbound: string;
    from: string;
  };
  mediaProxy: { mode: MediaProxyMode; cacheMaxMb: number; maxImageBytes: number };
  ai: {
    /** Server-provided AI providers, in the order they are tried. */
    providers: ServerAiProvider[];
    /** Speech-to-text service with a Whisper-compatible API (any vendor or local). */
    transcription?: { url: string; model: string; apiKey?: string };
    monthlyTokenBudget: number;
  };
  bridges: { rsshub?: string; rssBridge?: string };
  browser: { enabled: boolean };
  retention: {
    readItemDays: number;
    unreadItemDays: number;
    bodyDays: number;
    orphanSourceDays: number;
    uploadOriginalHours: number;
  };
  websub: { leaseSeconds: number };
}

/**
 * AI is provider-agnostic. Each server provider has an API style:
 *  - "openai": any OpenAI-compatible chat API (OpenAI, Mistral, OpenRouter, Groq, Ollama, LM Studio, vLLM, …)
 *  - "anthropic": the Anthropic Messages API (Claude), through the official SDK
 * Configure one with AI_API / AI_URL / AI_MODEL / AI_KEY / AI_NAME, or several with AI_1_*, AI_2_*, …
 * (tried in that order).
 */
export type AiApiStyle = "openai" | "anthropic";
export interface ServerAiProvider {
  id: string;
  name: string;
  api: AiApiStyle;
  url?: string;
  model: string;
  apiKey?: string;
}

/** Default model for the Anthropic API style when AI_MODEL is not set. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

function loadAiProviders(): ServerAiProvider[] {
  const out: ServerAiProvider[] = [];
  const prefixes = ["AI_", ...Array.from({ length: 9 }, (_, i) => `AI_${i + 1}_`)];
  for (const pre of prefixes) {
    const url = env(`${pre}URL`);
    const declared = env(`${pre}API`);
    if (!url && !declared) continue;
    const api: AiApiStyle = declared === "anthropic" ? "anthropic" : "openai";
    if (declared && declared !== "openai" && declared !== "anthropic") throw new Error(`${pre}API must be "openai" or "anthropic"`);
    const model = env(`${pre}MODEL`) ?? (api === "anthropic" ? DEFAULT_ANTHROPIC_MODEL : undefined);
    if (api === "openai" && !url) throw new Error(`${pre}URL is required for an OpenAI-compatible provider`);
    if (!model) throw new Error(`${pre}MODEL is required`);
    const id = pre === "AI_" ? "server:0" : `server:${pre.slice(3, -1)}`;
    const name = env(`${pre}NAME`) ?? (api === "anthropic" ? "Anthropic API" : new URL(url!).hostname);
    out.push({ id, name, api, url, model, apiKey: env(`${pre}KEY`) });
  }
  return out;
}

function loadSecret(dataDir: string): Buffer {
  const fromEnv = env("SECRET_KEY");
  if (fromEnv) return crypto.createHash("sha256").update(fromEnv).digest();
  // Development convenience: persist a random key in the data dir.
  const file = path.join(dataDir, "secret.key");
  try {
    return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
  } catch {
    const key = crypto.randomBytes(32);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, key.toString("hex"), { mode: 0o600 });
    return key;
  }
}

export function loadConfig(overrides: Partial<Record<string, string>> = {}): Config {
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined) process.env[k] = v;
  const nodeEnv = (env("NODE_ENV", "development") as Config["env"]) ?? "development";
  const dataDir = path.resolve(env("RSSLISTENER_DATA_DIR", "./data")!);
  fs.mkdirSync(dataDir, { recursive: true });
  const port = envInt("PORT", 8080);
  const publicUrlEnv = env("PUBLIC_URL");
  const publicUrl = (publicUrlEnv ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const roles = new Set(
    (env("ROLES", "api,worker,scheduler,smtp") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean) as Role[],
  );
  return {
    env: nodeEnv,
    dataDir,
    dbPath: env("RSSLISTENER_DB", path.join(dataDir, "rsslistener.db"))!,
    host: env("HOST", "0.0.0.0")!,
    port,
    publicUrl,
    publicUrlConfigured: publicUrlEnv !== undefined,
    secretKey: loadSecret(dataDir),
    roles,
    registration: env("REGISTRATION", "open") === "closed" ? "closed" : "open",
    fetch: {
      userAgent: env(
        "USER_AGENT",
        `RSSListenerBot/0.1 (+${publicUrl}; feed fetcher; respects robots.txt for scraping)`,
      )!,
      timeoutMs: envInt("FETCH_TIMEOUT_MS", 20000),
      maxBytes: envInt("FETCH_MAX_BYTES", 15 * 1024 * 1024),
      allowPrivateNetworks: envBool("ALLOW_PRIVATE_NETWORKS", nodeEnv !== "production"),
      perHostConcurrency: envInt("PER_HOST_CONCURRENCY", 2),
    },
    workers: { concurrency: envInt("WORKER_CONCURRENCY", 8), pollMs: envInt("WORKER_POLL_MS", 500) },
    scheduler: { tickMs: envInt("SCHEDULER_TICK_MS", 15000), batch: envInt("SCHEDULER_BATCH", 200) },
    email: {
      smtpInboundPort: envInt("SMTP_INBOUND_PORT", 2525),
      smtpInboundHost: env("SMTP_INBOUND_HOST", "0.0.0.0")!,
      inboundDomain: env("INBOUND_DOMAIN", "inbound.localhost")!,
      inboundHttpSecret: env("INBOUND_HTTP_SECRET"),
      maxMessageBytes: envInt("SMTP_MAX_BYTES", 25 * 1024 * 1024),
      outbound: env("SMTP_URL", "file")!,
      from: env("MAIL_FROM", "RSSListener <rsslistener@localhost>")!,
    },
    mediaProxy: {
      mode: (env("MEDIA_PROXY", "all") as MediaProxyMode) ?? "all",
      cacheMaxMb: envInt("MEDIA_CACHE_MAX_MB", 1024),
      maxImageBytes: envInt("MEDIA_MAX_IMAGE_BYTES", 15 * 1024 * 1024),
    },
    ai: {
      providers: loadAiProviders(),
      transcription: env("AI_TRANSCRIBE_URL")
        ? { url: env("AI_TRANSCRIBE_URL")!, model: env("AI_TRANSCRIBE_MODEL", "whisper-1")!, apiKey: env("AI_TRANSCRIBE_KEY") }
        : undefined,
      monthlyTokenBudget: envInt("AI_MONTHLY_TOKEN_BUDGET", 2_000_000),
    },
    bridges: { rsshub: env("RSSHUB_URL"), rssBridge: env("RSS_BRIDGE_URL") },
    browser: { enabled: envBool("BROWSER_RENDERING", false) },
    retention: {
      readItemDays: envInt("RETENTION_READ_DAYS", 90),
      unreadItemDays: envInt("RETENTION_UNREAD_DAYS", 365),
      bodyDays: envInt("RETENTION_BODY_DAYS", 60),
      orphanSourceDays: envInt("RETENTION_ORPHAN_SOURCE_DAYS", 7),
      uploadOriginalHours: envInt("RETENTION_UPLOAD_ORIGINAL_HOURS", 0),
    },
    websub: { leaseSeconds: envInt("WEBSUB_LEASE_SECONDS", 7 * 24 * 3600) },
  };
}
