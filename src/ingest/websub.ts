import crypto from "node:crypto";
import type { App } from "../app.js";
import { now } from "../db/db.js";
import type { SourceRow } from "../core/types.js";
import { decodeBody, httpFetch } from "./fetch.js";
import { parseFeed } from "./parsers/index.js";
import { hmac, randomToken, timingSafeEqualStr } from "../util/crypto.js";
import { log } from "../log.js";

/**
 * WebSub (W3C) subscriber: push delivery from hubs so new items arrive in seconds without
 * polling. Requires PUBLIC_URL so the hub can reach our callback.
 */
export class WebSub {
  constructor(private app: App) {}

  callbackToken(sourceId: number): string {
    return hmac(this.app.cfg.secretKey, `websub:${sourceId}`).toString("base64url").slice(0, 24);
  }

  callbackUrl(sourceId: number): string {
    return `${this.app.cfg.publicUrl}/websub/callback/${sourceId}/${this.callbackToken(sourceId)}`;
  }

  async request(sourceId: number, mode: "subscribe" | "unsubscribe"): Promise<void> {
    const src = this.app.sources.get(sourceId);
    if (!src?.websub_hub || !src.websub_topic) return;
    const secret = src.websub_secret ?? randomToken(24);
    const body = new URLSearchParams({
      "hub.mode": mode,
      "hub.topic": src.websub_topic,
      "hub.callback": this.callbackUrl(sourceId),
      "hub.secret": secret,
      "hub.lease_seconds": String(this.app.cfg.websub.leaseSeconds),
    }).toString();
    this.app.db.run(
      "UPDATE sources SET websub_secret=?, websub_state=? WHERE id=?",
      secret,
      mode === "subscribe" ? "pending" : "unsubscribing",
      sourceId,
    );
    const res = await httpFetch(src.websub_hub, {
      ...this.app.fetchOptions(),
      method: "POST",
      body,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      acceptErrors: true,
      timeoutMs: 15_000,
    });
    if (res.status !== 202 && res.status !== 204 && res.status !== 200) {
      this.app.db.run("UPDATE sources SET websub_state='failed' WHERE id=?", sourceId);
      log.info({ source: sourceId, status: res.status }, "websub subscription refused by hub");
    }
  }

  /** GET callback: intent verification. Returns the challenge to echo, or null to 404. */
  verify(sourceId: number, token: string, q: Record<string, string | undefined>): string | null {
    if (!timingSafeEqualStr(token, this.callbackToken(sourceId))) return null;
    const src = this.app.sources.get(sourceId);
    if (!src) return null;
    const mode = q["hub.mode"];
    if (mode === "denied") {
      this.app.db.run("UPDATE sources SET websub_state='denied' WHERE id=?", sourceId);
      return "";
    }
    if (!q["hub.challenge"] || q["hub.topic"] !== src.websub_topic) return null;
    if (mode === "subscribe" && (src.websub_state === "pending" || src.websub_state === "active")) {
      const lease = Number(q["hub.lease_seconds"] ?? this.app.cfg.websub.leaseSeconds);
      this.app.db.run(
        "UPDATE sources SET websub_state='active', websub_lease_until=? WHERE id=?",
        now() + lease * 1000,
        sourceId,
      );
      return q["hub.challenge"]!;
    }
    if (mode === "unsubscribe" && src.websub_state === "unsubscribing") {
      this.app.db.run("UPDATE sources SET websub_state=NULL, websub_lease_until=NULL WHERE id=?", sourceId);
      return q["hub.challenge"]!;
    }
    return null;
  }

  /** POST callback: content distribution with X-Hub-Signature verification. */
  receive(sourceId: number, token: string, raw: Buffer, headers: Record<string, string | string[] | undefined>): number {
    if (!timingSafeEqualStr(token, this.callbackToken(sourceId))) return 404;
    const src = this.app.sources.get(sourceId);
    if (!src || src.websub_state !== "active" || !src.websub_secret) return 410;
    const sig = String(headers["x-hub-signature"] ?? "");
    const m = sig.match(/^(sha1|sha256|sha384|sha512)=([0-9a-f]+)$/i);
    if (!m) return 202; // spec: acknowledge but discard unsigned content when a secret was set
    const expected = crypto.createHmac(m[1].toLowerCase(), src.websub_secret).update(raw).digest("hex");
    if (!timingSafeEqualStr(expected, m[2].toLowerCase())) {
      log.warn({ source: sourceId }, "websub signature mismatch");
      return 202;
    }
    try {
      const feed = parseFeed(decodeBody(raw, String(headers["content-type"] ?? "")), src.url);
      this.app.pipeline.ingest(src as SourceRow, feed.entries, { via: "websub", feedLang: feed.lang, siteUrl: feed.siteUrl ?? src.site_url ?? undefined });
    } catch (e) {
      log.warn({ source: sourceId, err: (e as Error).message }, "websub payload rejected");
    }
    return 202;
  }

  /** Renew leases that expire within a day; drop subscriptions for orphaned sources. */
  renewDue(): void {
    const soon = now() + 86400_000;
    for (const s of this.app.db.all<{ id: number; subs: number }>(
      `SELECT id, (SELECT COUNT(*) FROM subscriptions WHERE source_id=sources.id) subs FROM sources
       WHERE websub_state='active' AND websub_lease_until < ?`,
      soon,
    )) {
      this.app.queue.enqueue("websub", { sourceId: s.id, mode: s.subs ? "subscribe" : "unsubscribe" }, { dedupeKey: `websub:${s.id}` });
    }
  }
}
