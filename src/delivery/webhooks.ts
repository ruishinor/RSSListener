import crypto from "node:crypto";
import type { App } from "../app.js";
import { now, parseJson } from "../db/db.js";
import { httpFetch } from "../ingest/fetch.js";
import { decryptSecret, encryptSecret, randomToken, timingSafeEqualStr } from "../util/crypto.js";
import { metrics } from "../metrics.js";

export const WEBHOOK_EVENTS = ["rule.matched", "item.new", "digest.ready", "webhook.test"] as const;

/** Standard Webhooks signature: v1,<base64(HMAC-SHA256(secret, `${id}.${ts}.${body}`))> */
export function signWebhook(secret: string, msgId: string, timestampS: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return "v1," + crypto.createHmac("sha256", key).update(`${msgId}.${timestampS}.${body}`).digest("base64");
}

export function verifyWebhook(secret: string, headers: Record<string, string>, body: string, toleranceS = 300): boolean {
  const id = headers["webhook-id"];
  const ts = Number(headers["webhook-timestamp"]);
  if (!id || !Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > toleranceS) return false;
  const expected = signWebhook(secret, id, ts, body).slice(3);
  return (headers["webhook-signature"] ?? "")
    .split(" ")
    .some((s) => s.startsWith("v1,") && timingSafeEqualStr(s.slice(3), expected));
}

interface HookRow {
  id: number;
  user_id: number;
  name: string;
  url: string;
  secret_enc: string;
  events: string;
  enabled: number;
  failure_count: number;
}

export class Webhooks {
  constructor(private app: App) {}

  create(userId: number, input: { name: string; url: string; events?: string[] }) {
    const u = new URL(input.url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("webhook URL must be http(s)");
    const events = (input.events?.length ? input.events : ["rule.matched"]).filter((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e));
    const secret = `whsec_${crypto.randomBytes(24).toString("base64")}`;
    const r = this.app.db.run(
      "INSERT INTO webhooks(user_id, name, url, secret_enc, events, created_at) VALUES (?,?,?,?,?,?)",
      userId,
      input.name || u.hostname,
      u.toString(),
      encryptSecret(this.app.cfg.secretKey, secret),
      JSON.stringify(events),
      now(),
    );
    return { id: r.lastInsertRowid, secret };
  }

  list(userId: number) {
    return this.app.db
      .all<HookRow & { last_status: number | null; last_delivery_at: number | null }>("SELECT * FROM webhooks WHERE user_id=? ORDER BY id", userId)
      .map((h) => ({ id: h.id, name: h.name, url: h.url, events: parseJson<string[]>(h.events, []), enabled: !!h.enabled, failureCount: h.failure_count, lastStatus: h.last_status, lastDeliveryAt: h.last_delivery_at }));
  }

  update(userId: number, id: number, patch: { enabled?: boolean; events?: string[]; name?: string }) {
    if (patch.enabled !== undefined) this.app.db.run("UPDATE webhooks SET enabled=?, failure_count=0 WHERE id=? AND user_id=?", patch.enabled, id, userId);
    if (patch.events) this.app.db.run("UPDATE webhooks SET events=? WHERE id=? AND user_id=?", JSON.stringify(patch.events), id, userId);
    if (patch.name) this.app.db.run("UPDATE webhooks SET name=? WHERE id=? AND user_id=?", patch.name, id, userId);
  }

  remove(userId: number, id: number): void {
    this.app.db.run("DELETE FROM webhooks WHERE id=? AND user_id=?", id, userId);
  }

  deliveries(userId: number, id: number) {
    return this.app.db.all(
      `SELECT d.id, d.event, d.status, d.attempts, d.response_code, d.last_error, d.created_at, d.delivered_at
       FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE w.user_id=? AND w.id=? ORDER BY d.id DESC LIMIT 50`,
      userId,
      id,
    );
  }

  itemPayload(itemId: number) {
    const r = this.app.db.get<any>(
      `SELECT i.id, i.title, i.url, i.author, i.summary, i.kind, i.lang, i.image_url, i.published_at, i.cluster_id, s.id sid, s.title stitle, s.url surl
       FROM items i JOIN sources s ON s.id = i.source_id WHERE i.id=?`,
      itemId,
    );
    if (!r) return { id: itemId };
    return {
      id: r.id,
      title: r.title,
      url: r.url,
      author: r.author,
      summary: r.summary,
      kind: r.kind,
      lang: r.lang,
      imageUrl: r.image_url,
      publishedAt: new Date(r.published_at).toISOString(),
      storyId: r.cluster_id,
      source: { id: r.sid, title: r.stitle, url: r.surl },
      readerUrl: `${this.app.cfg.publicUrl}/?item=${r.id}`,
    };
  }

  emit(userId: number, event: string, data: unknown, onlyWebhookId?: number): number {
    const hooks = this.app.db.all<HookRow>("SELECT * FROM webhooks WHERE user_id=? AND enabled=1", userId);
    let n = 0;
    for (const h of hooks) {
      if (onlyWebhookId && h.id !== onlyWebhookId) continue;
      const events = parseJson<string[]>(h.events, []);
      if (!onlyWebhookId && events.length && !events.includes(event)) continue; // empty list = all events
      const msgId = `msg_${randomToken(18)}`;
      const r = this.app.db.run(
        "INSERT INTO webhook_deliveries(webhook_id, msg_id, event, payload, created_at) VALUES (?,?,?,?,?)",
        h.id,
        msgId,
        event,
        JSON.stringify({ type: event, timestamp: new Date().toISOString(), data }),
        now(),
      );
      this.app.queue.enqueue("webhook", { deliveryId: r.lastInsertRowid }, { maxAttempts: 8, priority: 3 });
      n++;
    }
    return n;
  }

  async deliver(deliveryId: number): Promise<void> {
    const d = this.app.db.get<{ id: number; webhook_id: number; msg_id: string; payload: string; status: string; attempts: number }>(
      "SELECT * FROM webhook_deliveries WHERE id=?",
      deliveryId,
    );
    if (!d || d.status === "delivered") return;
    const h = this.app.db.get<HookRow>("SELECT * FROM webhooks WHERE id=?", d.webhook_id);
    if (!h || !h.enabled) return;
    const secret = decryptSecret(this.app.cfg.secretKey, h.secret_enc);
    const ts = Math.floor(Date.now() / 1000);
    let status = 0;
    let error: string | undefined;
    try {
      const res = await httpFetch(h.url, {
        ...this.app.fetchOptions(),
        method: "POST",
        body: d.payload,
        acceptErrors: true,
        timeoutMs: 15_000,
        maxRedirects: 0,
        maxBytes: 64 * 1024,
        headers: {
          "content-type": "application/json",
          "webhook-id": d.msg_id,
          "webhook-timestamp": String(ts),
          "webhook-signature": signWebhook(secret, d.msg_id, ts, d.payload),
        },
      });
      status = res.status;
    } catch (e) {
      error = (e as Error).message;
    }
    const ok = status >= 200 && status < 300;
    this.app.db.run(
      "UPDATE webhook_deliveries SET status=?, attempts=attempts+1, response_code=?, last_error=?, delivered_at=? WHERE id=?",
      ok ? "delivered" : "failed",
      status || null,
      error ?? (ok ? null : `HTTP ${status}`),
      ok ? now() : null,
      d.id,
    );
    this.app.db.run(
      `UPDATE webhooks SET last_status=?, last_delivery_at=?, failure_count=CASE WHEN ? THEN 0 ELSE failure_count+1 END,
         enabled=CASE WHEN ? = 0 AND failure_count >= 49 THEN 0 ELSE enabled END WHERE id=?`,
      status || null,
      now(),
      ok,
      ok ? 1 : 0,
      h.id,
    );
    metrics.webhooks.inc({ outcome: ok ? "ok" : "failed" });
    if (!ok) throw new Error(error ?? `webhook returned HTTP ${status}`);
  }
}
