import dns from "node:dns";
import net from "node:net";
import { Agent, fetch as ufetch, type Dispatcher } from "undici";

/** Raised when a URL resolves to a private/reserved address (SSRF protection). */
export class SsrfError extends Error {
  readonly code = "SSRF_BLOCKED";
}
export class FetchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

const blocked = new net.BlockList();
for (const [net4, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net4, prefix, "ipv4");
for (const [net6, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["100::", 64],
] as const)
  blocked.addSubnet(net6, prefix, "ipv6");

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return blocked.check(ip, "ipv4");
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    // IPv4-mapped / NAT64 addresses embed an IPv4 address in the low 32 bits.
    const mapped = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blocked.check(mapped[1], "ipv4");
    const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16),
        lo = parseInt(hexMapped[2], 16);
      return blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, "ipv4");
    }
    return blocked.check(ip, "ipv6");
  }
  return true;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: any, family?: number) => void;

/** A dns.lookup replacement that refuses private addresses at connect time (DNS-rebinding safe). */
export function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: dns.LookupOptions | number | LookupCb, cb?: LookupCb): void => {
    const callback = (typeof options === "function" ? options : cb) as LookupCb;
    const opts: dns.LookupOptions = typeof options === "object" ? options : {};
    dns.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return callback(err, undefined);
      const list = addrs as dns.LookupAddress[];
      if (!allowPrivate) {
        const bad = list.find((a) => isPrivateAddress(a.address));
        if (bad) return callback(new SsrfError(`blocked private address ${bad.address} for ${hostname}`), undefined);
      }
      if (opts.all) callback(null, list);
      else callback(null, list[0]?.address, list[0]?.family);
    });
  };
}

const agents = new Map<boolean, Dispatcher>();
export function agentFor(allowPrivate: boolean): Dispatcher {
  let a = agents.get(allowPrivate);
  if (!a) {
    a = new Agent({
      connect: { lookup: guardedLookup(allowPrivate) as any, timeout: 10_000 },
      keepAliveTimeout: 10_000,
      connections: 64,
    });
    agents.set(allowPrivate, a);
  }
  return a;
}

export interface FetchOptions {
  method?: string;
  etag?: string | null;
  lastModified?: string | null;
  accept?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  userAgent: string;
  allowPrivate: boolean;
  /** Return the response even for 4xx/5xx instead of throwing. */
  acceptErrors?: boolean;
}

export interface FetchResult {
  status: number;
  url: string;
  /** Set when every redirect hop was permanent (301/308): the source should move. */
  permanentRedirect?: string;
  notModified: boolean;
  headers: Record<string, string>;
  body: Buffer;
  contentType: string;
  etag?: string;
  lastModified?: string;
  retryAfterMs?: number;
  maxAgeS?: number;
  elapsedMs: number;
}

export function assertHttpUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new FetchError(`invalid URL: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new FetchError(`unsupported scheme ${u.protocol}`);
  if (u.username || u.password) {
    // Credentials in URLs are allowed for feeds behind basic auth; never logged.
  }
  return u;
}

/**
 * Refuse IP-literal hosts in private ranges. Hostnames are checked at connect time by
 * guardedLookup, but undici skips DNS lookup for IP literals, so those are checked here.
 */
export function assertAllowedHost(url: URL, allowPrivate: boolean): void {
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && isPrivateAddress(host)) throw new SsrfError(`blocked private address ${host}`);
}

export function parseRetryAfter(v: string | null | undefined): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : undefined;
}

/**
 * HTTP GET with conditional request headers, manual redirect handling (so every hop is
 * SSRF-checked), body size cap and timeout.
 */
export async function httpFetch(rawUrl: string, opts: FetchOptions): Promise<FetchResult> {
  const started = Date.now();
  const maxBytes = opts.maxBytes ?? 15 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let url = assertHttpUrl(rawUrl);
  let allPermanent = true;
  let hops = 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new FetchError(`timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    for (;;) {
      const headers: Record<string, string> = {
        "user-agent": opts.userAgent,
        accept:
          opts.accept ??
          "application/rss+xml, application/atom+xml, application/feed+json, application/json;q=0.9, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5",
        ...opts.headers,
      };
      if (url.username || url.password) {
        headers.authorization =
          "Basic " + Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64");
      }
      if (hops === 0 && opts.etag) headers["if-none-match"] = opts.etag;
      if (hops === 0 && opts.lastModified) headers["if-modified-since"] = opts.lastModified;
      assertAllowedHost(url, opts.allowPrivate);
      const target = new URL(url.toString());
      target.username = "";
      target.password = "";
      const res = await ufetch(target.toString(), {
        method: opts.method ?? "GET",
        headers,
        body: opts.body,
        redirect: "manual",
        signal: controller.signal,
        dispatcher: agentFor(opts.allowPrivate),
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc) throw new FetchError(`redirect without location`, res.status);
        if (++hops > (opts.maxRedirects ?? 5)) throw new FetchError("too many redirects", res.status);
        if (res.status !== 301 && res.status !== 308) allPermanent = false;
        url = assertHttpUrl(new URL(loc, url).toString());
        continue;
      }
      const hdrs: Record<string, string> = {};
      res.headers.forEach((v, k) => (hdrs[k] = v));
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      const cc = res.headers.get("cache-control") ?? "";
      const maxAge = cc.match(/max-age=(\d+)/i);
      const base = {
        status: res.status,
        url: url.toString(),
        permanentRedirect: hops > 0 && allPermanent ? url.toString() : undefined,
        headers: hdrs,
        contentType: res.headers.get("content-type") ?? "",
        etag: res.headers.get("etag") ?? undefined,
        lastModified: res.headers.get("last-modified") ?? undefined,
        retryAfterMs,
        maxAgeS: maxAge ? Number(maxAge[1]) : undefined,
      };
      if (res.status === 304) {
        await res.body?.cancel().catch(() => {});
        return { ...base, notModified: true, body: Buffer.alloc(0), elapsedMs: Date.now() - started };
      }
      if (res.status >= 400 && !opts.acceptErrors) {
        await res.body?.cancel().catch(() => {});
        throw new FetchError(`HTTP ${res.status}`, res.status, retryAfterMs);
      }
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (declared > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new FetchError(`response too large (${declared} bytes)`, res.status);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new FetchError(`response exceeded ${maxBytes} bytes`, res.status);
          }
          chunks.push(Buffer.from(value));
        }
      }
      return { ...base, notModified: false, body: Buffer.concat(chunks), elapsedMs: Date.now() - started };
    }
  } catch (e) {
    if (controller.signal.aborted && !(e instanceof FetchError)) throw new FetchError(`timeout after ${timeoutMs}ms`);
    const cause = (e as { cause?: unknown }).cause;
    if (cause instanceof SsrfError) throw cause;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Decode bytes to text: BOM > HTTP charset > XML declaration > HTML meta > UTF-8, with a
 * windows-1252 fallback when undeclared bytes are not valid UTF-8 (common on old feeds).
 */
export function decodeBody(buf: Buffer, contentType = ""): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  let label = contentType.match(/charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
  if (!label) {
    const head = buf.subarray(0, 2048).toString("latin1");
    label =
      head.match(/<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/i)?.[1] ??
      head.match(/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
  }
  if (label) {
    try {
      return new TextDecoder(label.toLowerCase()).decode(buf);
    } catch {
      /* unknown label → fall through */
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("windows-1252").decode(buf);
  }
}

/** Simple per-host concurrency limiter (politeness). */
export class HostLimiter {
  private active = new Map<string, number>();
  private waiters = new Map<string, Array<() => void>>();
  constructor(private perHost: number) {}

  async run<T>(url: string, fn: () => Promise<T>): Promise<T> {
    let host: string;
    try {
      host = new URL(url).host;
    } catch {
      host = "invalid";
    }
    while ((this.active.get(host) ?? 0) >= this.perHost) {
      await new Promise<void>((resolve) => {
        const list = this.waiters.get(host) ?? [];
        list.push(resolve);
        this.waiters.set(host, list);
      });
    }
    this.active.set(host, (this.active.get(host) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      this.active.set(host, (this.active.get(host) ?? 1) - 1);
      const next = this.waiters.get(host)?.shift();
      next?.();
    }
  }
}
