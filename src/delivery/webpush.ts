import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { App } from "../app.js";
import { now } from "../db/db.js";
import { httpFetch } from "../ingest/fetch.js";
import { log } from "../log.js";
import { kvGet, kvSet } from "../util/kv.js";

/**
 * Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291),
 * using only node:crypto. Keys live in VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY or are generated
 * once into <data>/vapid.json.
 */

export const b64url = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
export const fromB64url = (s: string) => Buffer.from(s, "base64url");

export interface VapidKeys {
  publicKey: string; // base64url, uncompressed P-256 point (65 bytes)
  privateKey: string; // base64url, 32 bytes
}

export function generateVapidKeys(): VapidKeys {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(ecdh.getPrivateKey()) };
}

function signingKey(keys: VapidKeys): crypto.KeyObject {
  const pub = fromB64url(keys.publicKey);
  return crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)), d: keys.privateKey },
    format: "jwk",
  });
}

/** VAPID Authorization header value for a push endpoint. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, ttlS = 12 * 3600): string {
  const header = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + ttlS, sub: subject })));
  const sig = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), { key: signingKey(keys), dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${keys.publicKey}`;
}

const hmac = (key: Buffer, data: Buffer) => crypto.createHmac("sha256", key).update(data).digest();

/** RFC 8291 encryption of one record. Returns the full aes128gcm body. */
export function encryptPayload(payload: Buffer, p256dh: string, auth: string, opts: { salt?: Buffer; serverKeys?: crypto.ECDH } = {}): Buffer {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error("invalid push subscription keys");
  const as = opts.serverKeys ?? crypto.createECDH("prime256v1");
  if (!opts.serverKeys) as.generateKeys();
  const asPublic = as.getPublicKey();
  const ecdhSecret = as.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const salt = opts.salt ?? crypto.randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const plaintext = Buffer.concat([payload, Buffer.from([2])]); // 0x02: last record, no padding
  const rs = 4096;
  if (plaintext.length + 16 > rs) throw new Error("push payload too large");
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** Receiver-side decryption (used by tests and for verifying interop). */
export function decryptPayload(body: Buffer, ua: crypto.ECDH, auth: string): Buffer {
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const ecdhSecret = ua.computeSecret(asPublic);
  const prkKey = hmac(fromB64url(auth), ecdhSecret);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = pt.length - 1;
  while (end >= 0 && pt[end] === 0) end--;
  return pt.subarray(0, end); // drop the delimiter byte
}

export interface PushMessage {
  title: string;
  body?: string;
  url?: string;
  tag?: string;
  icon?: string;
}

interface SubRow {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
}

const MAX_PER_HOUR = 30;

export class WebPush {
  private keys?: VapidKeys;
  constructor(private app: App) {}

  vapid(): VapidKeys {
    if (this.keys) return this.keys;
    const env = process.env;
    if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) return (this.keys = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY });
    const file = path.join(this.app.cfg.dataDir, "vapid.json");
    try {
      this.keys = JSON.parse(fs.readFileSync(file, "utf8")) as VapidKeys;
    } catch {
      this.keys = generateVapidKeys();
      fs.writeFileSync(file, JSON.stringify(this.keys), { mode: 0o600 });
    }
    return this.keys;
  }

  subject(): string {
    if (process.env.VAPID_SUBJECT) return process.env.VAPID_SUBJECT;
    const u = new URL(this.app.cfg.publicUrl);
    return u.protocol === "https:" ? u.origin : `mailto:rsslistener@${u.hostname.includes(".") ? u.hostname : "localhost.localdomain"}`;
  }

  subscribe(userId: number, sub: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent?: string): void {
    const url = new URL(sub.endpoint);
    if (url.protocol !== "https:" && !this.app.cfg.fetch.allowPrivateNetworks) throw new Error("push endpoint must use https");
    if (fromB64url(sub.keys.p256dh).length !== 65 || fromB64url(sub.keys.auth).length < 16) throw new Error("invalid push subscription keys");
    this.app.db.run(
      `INSERT INTO push_subscriptions(user_id, endpoint, p256dh, auth, user_agent, created_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth, failure_count=0`,
      userId,
      sub.endpoint,
      sub.keys.p256dh,
      sub.keys.auth,
      userAgent?.slice(0, 200) ?? null,
      now(),
    );
  }

  unsubscribe(userId: number, endpoint: string): void {
    this.app.db.run("DELETE FROM push_subscriptions WHERE user_id=? AND endpoint=?", userId, endpoint);
  }

  count(userId: number): number {
    return this.app.db.get<{ n: number }>("SELECT COUNT(*) n FROM push_subscriptions WHERE user_id=?", userId)!.n;
  }

  /** Send to every device of a user. Throws if every delivery failed transiently (job retry). */
  async notify(userId: number, msg: PushMessage, opts: { rateLimit?: boolean; urgency?: "low" | "normal" | "high" } = {}): Promise<{ sent: number; failed: number }> {
    const subs = this.app.db.all<SubRow>("SELECT * FROM push_subscriptions WHERE user_id=?", userId);
    if (!subs.length) return { sent: 0, failed: 0 };
    if (opts.rateLimit !== false) {
      const key = `push-rate:${userId}:${Math.floor(Date.now() / 3600_000)}`;
      const n = Number(kvGet(this.app.db, key) ?? "0");
      if (n >= MAX_PER_HOUR) return { sent: 0, failed: 0 };
      kvSet(this.app.db, key, String(n + 1), 2 * 3600_000);
    }
    const payload = Buffer.from(JSON.stringify({ ...msg, title: msg.title.slice(0, 120), body: msg.body?.slice(0, 300) }));
    let sent = 0,
      failed = 0,
      transient = 0;
    for (const s of subs) {
      const r = await this.send(s, payload, opts.urgency ?? "normal");
      if (r === "ok") sent++;
      else {
        failed++;
        if (r === "retry") transient++;
      }
    }
    if (transient && !sent) throw new Error(`push delivery failed for ${transient} device(s)`);
    return { sent, failed };
  }

  private async send(s: SubRow, payload: Buffer, urgency: string): Promise<"ok" | "gone" | "retry"> {
    const db = this.app.db;
    try {
      const res = await httpFetch(s.endpoint, {
        ...this.app.fetchOptions(),
        method: "POST",
        body: encryptPayload(payload, s.p256dh, s.auth),
        acceptErrors: true,
        maxRedirects: 0,
        timeoutMs: 15_000,
        maxBytes: 64 * 1024,
        headers: {
          authorization: vapidAuthorization(s.endpoint, this.vapid(), this.subject()),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: "86400",
          urgency,
        },
      });
      if (res.status >= 200 && res.status < 300) {
        db.run("UPDATE push_subscriptions SET last_success_at=?, failure_count=0 WHERE id=?", now(), s.id);
        return "ok";
      }
      if (res.status === 404 || res.status === 410) {
        db.run("DELETE FROM push_subscriptions WHERE id=?", s.id); // browser unsubscribed or expired
        return "gone";
      }
      log.warn({ status: res.status, host: new URL(s.endpoint).host }, "push delivery rejected");
    } catch (e) {
      log.warn({ err: (e as Error).message, host: new URL(s.endpoint).host }, "push delivery failed");
    }
    db.run("UPDATE push_subscriptions SET failure_count=failure_count+1 WHERE id=?", s.id);
    db.run("DELETE FROM push_subscriptions WHERE id=? AND failure_count >= 20", s.id);
    return "retry";
  }

  /** Rule/monitor alert for one item. */
  async ruleAlert(userId: number, itemId: number, ruleId: number): Promise<void> {
    const row = this.app.db.get<{ title: string; source: string; rule: string }>(
      `SELECT i.title, COALESCE(sub.title, s.title) source, r.name rule FROM items i JOIN sources s ON s.id=i.source_id
       JOIN rules r ON r.id=? LEFT JOIN subscriptions sub ON sub.source_id=s.id AND sub.user_id=? WHERE i.id=?`,
      ruleId,
      userId,
      itemId,
    );
    if (!row) return;
    await this.notify(userId, { title: row.title, body: `${row.rule} · ${row.source ?? ""}`, url: `/?item=${itemId}`, tag: `rule-${ruleId}-${itemId}` });
  }
}
