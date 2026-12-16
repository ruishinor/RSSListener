import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fetch as ufetch } from "undici";
import type { App } from "../app.js";
import { parseJson } from "../db/db.js";
import type { UserSettings } from "../core/types.js";
import { agentFor, assertAllowedHost } from "../ingest/fetch.js";
import { deriveKey, hmac, sha256Hex, timingSafeEqualStr } from "../util/crypto.js";
import { metrics } from "../metrics.js";

/**
 * Privacy media proxy: /media/<sig>/<base64url(url)>
 * - HMAC-signed URLs (no open proxy), SSRF-safe connections, strips cookies & referrer
 * - only image/audio/video content types; SVG served under a sandbox CSP
 * - images cached on disk (TTL + size cap, LRU eviction); audio/video streamed with Range
 */
export interface ProxyResponse {
  status: number;
  headers: Record<string, string>;
  body?: Buffer | Readable;
}

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-site",
};

export class MediaProxy {
  private key: Buffer;
  readonly cacheDir: string;

  constructor(private app: App) {
    this.key = deriveKey(app.cfg.secretKey, "media-proxy");
    this.cacheDir = path.join(app.cfg.dataDir, "media");
  }

  enabledFor(userId?: number): boolean {
    if (this.app.cfg.mediaProxy.mode === "off") return false;
    if (userId === undefined) return true;
    const u = this.app.users.byId(userId);
    return parseJson<UserSettings>(u?.settings, {}).mediaProxy !== false;
  }

  sign(url: string): string {
    return hmac(this.key, url).toString("base64url").slice(0, 22);
  }

  url(original: string): string {
    if (!/^https?:\/\//i.test(original)) return original;
    if (this.app.cfg.mediaProxy.mode === "http-only" && original.startsWith("https:")) return original;
    return `/media/${this.sign(original)}/${Buffer.from(original).toString("base64url")}`;
  }

  verify(sig: string, encoded: string): string | null {
    let url: string;
    try {
      url = Buffer.from(encoded, "base64url").toString("utf8");
    } catch {
      return null;
    }
    return /^https?:\/\//i.test(url) && timingSafeEqualStr(sig, this.sign(url)) ? url : null;
  }

  private cachePaths(url: string) {
    const h = sha256Hex(url);
    const dir = path.join(this.cacheDir, h.slice(0, 2));
    return { dir, body: path.join(dir, `${h}.bin`), meta: path.join(dir, `${h}.json`) };
  }

  async handle(sig: string, encoded: string, range?: string): Promise<ProxyResponse> {
    const url = this.verify(sig, encoded);
    if (!url) {
      metrics.mediaProxy.inc({ outcome: "bad_signature" });
      return { status: 403, headers: {} };
    }
    const p = this.cachePaths(url);
    if (!range) {
      try {
        const meta = JSON.parse(fs.readFileSync(p.meta, "utf8")) as { type: string; at: number };
        if (Date.now() - meta.at < 7 * 86400_000) {
          const now = new Date();
          fs.utimesSync(p.meta, now, now); // LRU touch
          metrics.mediaProxy.inc({ outcome: "hit" });
          return { status: 200, headers: { ...SECURITY_HEADERS, "content-type": meta.type, "cache-control": "public, max-age=604800, immutable", "x-cache": "HIT" }, body: fs.readFileSync(p.body) };
        }
      } catch {
        /* miss */
      }
    }
    const headers: Record<string, string> = { "user-agent": this.app.cfg.fetch.userAgent, accept: "image/*,audio/*,video/*;q=0.9,*/*;q=0.1" };
    if (range) headers.range = range;
    let res;
    try {
      // Manual redirects so every hop passes the SSRF checks.
      const allowPrivate = this.app.cfg.fetch.allowPrivateNetworks;
      let target = new URL(url);
      for (let hop = 0; ; hop++) {
        if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("bad scheme");
        assertAllowedHost(target, allowPrivate);
        res = await ufetch(target, { headers, redirect: "manual", dispatcher: agentFor(allowPrivate), signal: AbortSignal.timeout(30_000) });
        const loc = res.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(res.status) || !loc) break;
        await res.body?.cancel().catch(() => {});
        if (hop >= 5) throw new Error("too many redirects");
        target = new URL(loc, target);
      }
    } catch {
      metrics.mediaProxy.inc({ outcome: "upstream_error" });
      return { status: 502, headers: {} };
    }
    if (res.status >= 400) {
      await res.body?.cancel().catch(() => {});
      metrics.mediaProxy.inc({ outcome: `upstream_${res.status}` });
      return { status: res.status === 404 ? 404 : 502, headers: {} };
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!/^(image|audio|video)\//.test(type) && type !== "application/ogg") {
      await res.body?.cancel().catch(() => {});
      metrics.mediaProxy.inc({ outcome: "bad_type" });
      return { status: 415, headers: {} };
    }
    const out: Record<string, string> = { ...SECURITY_HEADERS, "content-type": type, "cache-control": "public, max-age=604800", "x-cache": "MISS" };
    for (const h of ["content-length", "content-range", "accept-ranges", "last-modified", "etag"]) {
      const v = res.headers.get(h);
      if (v) out[h] = v;
    }
    if (type.startsWith("image/") && !range) {
      const max = this.app.cfg.mediaProxy.maxImageBytes;
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = res.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
          await reader.cancel().catch(() => {});
          metrics.mediaProxy.inc({ outcome: "too_large" });
          return { status: 413, headers: {} };
        }
        chunks.push(Buffer.from(value));
      }
      const body = Buffer.concat(chunks);
      try {
        fs.mkdirSync(p.dir, { recursive: true });
        fs.writeFileSync(p.body, body);
        fs.writeFileSync(p.meta, JSON.stringify({ type, at: Date.now() }));
      } catch {
        /* cache is best-effort */
      }
      out["content-length"] = String(body.length);
      metrics.mediaProxy.inc({ outcome: "miss" });
      return { status: 200, headers: out, body };
    }
    metrics.mediaProxy.inc({ outcome: "stream" });
    return { status: res.status, headers: out, body: Readable.fromWeb(res.body as any) };
  }

  /** Evict least-recently-used cache entries above the size cap. */
  evict(): number {
    const cap = this.app.cfg.mediaProxy.cacheMaxMb * 1024 * 1024;
    if (!fs.existsSync(this.cacheDir)) return 0;
    const entries: Array<{ body: string; meta: string; size: number; atime: number }> = [];
    let total = 0;
    for (const d of fs.readdirSync(this.cacheDir)) {
      const dir = path.join(this.cacheDir, d);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        const meta = path.join(dir, f);
        const body = meta.replace(/\.json$/, ".bin");
        try {
          const size = fs.statSync(body).size;
          total += size;
          entries.push({ body, meta, size, atime: fs.statSync(meta).mtimeMs });
        } catch {
          fs.rmSync(meta, { force: true });
        }
      }
    }
    let removed = 0;
    entries.sort((a, b) => a.atime - b.atime);
    for (const e of entries) {
      if (total <= cap) break;
      fs.rmSync(e.body, { force: true });
      fs.rmSync(e.meta, { force: true });
      total -= e.size;
      removed++;
    }
    return removed;
  }
}
