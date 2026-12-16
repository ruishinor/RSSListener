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
    anthropicApiKey?: string;
    /** Server-paid Claude provider is available (API key set, or SDK default credentials allowed). */
    anthropicEnabled: boolean;
    anthropicModel: string;
    openaiCompatUrl?: string;
    openaiCompatModel?: string;
    openaiCompatApiKey?: string;
    whisperUrl?: string;
    whisperModel: string;
    defaultChain: string[];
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
  const dataDir = path.resolve(env("READER_DATA_DIR", "./data")!);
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
    dbPath: env("READER_DB", path.join(dataDir, "reader.db"))!,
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
        `ReaderBot/0.1 (+${publicUrl}; feed fetcher; respects robots.txt for scraping)`,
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
      from: env("MAIL_FROM", "Reader <reader@localhost>")!,
    },
    mediaProxy: {
      mode: (env("MEDIA_PROXY", "all") as MediaProxyMode) ?? "all",
      cacheMaxMb: envInt("MEDIA_CACHE_MAX_MB", 1024),
      maxImageBytes: envInt("MEDIA_MAX_IMAGE_BYTES", 15 * 1024 * 1024),
    },
    ai: {
      anthropicApiKey: env("ANTHROPIC_API_KEY"),
      // Opt in to the SDK's own credential lookup (e.g. a profile from `ant auth login` on this host).
      anthropicEnabled: !!env("ANTHROPIC_API_KEY") || envBool("ANTHROPIC_USE_DEFAULT_CREDENTIALS", false),
      anthropicModel: env("ANTHROPIC_MODEL", "claude-opus-5-5")!,
      openaiCompatUrl: env("OPENAI_COMPAT_URL"),
      openaiCompatModel: env("OPENAI_COMPAT_MODEL"),
      openaiCompatApiKey: env("OPENAI_COMPAT_API_KEY"),
      whisperUrl: env("WHISPER_URL"),
      whisperModel: env("WHISPER_MODEL", "whisper-1")!,
      defaultChain: (env("AI_DEFAULT_CHAIN", "local,anthropic,extractive") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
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
