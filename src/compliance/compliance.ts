import fs from "node:fs";
import type { App } from "../app.js";
import { now, parseJson } from "../db/db.js";
import { exportOpml } from "../delivery/opml.js";
import { log } from "../log.js";

/**
 * Retention, data portability, account deletion, takedowns. Hot metadata is kept longer than
 * cold bodies; starred and tagged items are never purged automatically.
 */
export class Compliance {
  constructor(private app: App) {}

  async maintenance(task: string): Promise<void> {
    if (task === "retention") log.info(this.retention(), "retention pass");
    else if (task === "evict-media") this.app.proxy.evict();
    else if (task === "uploads") this.app.uploads.purgeExpired();
  }

  retention(at = now()) {
    const db = this.app.db;
    const r = this.app.cfg.retention;
    const day = 86400_000;
    const protectedItems = `SELECT item_id FROM user_items WHERE starred=1 UNION SELECT item_id FROM item_tags`;
    return db.tx(() => {
      const bodies = db.run(
        `DELETE FROM item_bodies WHERE item_id IN (SELECT id FROM items WHERE ingested_at < ?) AND item_id NOT IN (${protectedItems})`,
        at - r.bodyDays * day,
      ).changes;
      const readStates = db.run(
        `DELETE FROM user_items WHERE read=1 AND starred=0 AND published_at < ? AND item_id NOT IN (SELECT item_id FROM item_tags WHERE item_tags.user_id = user_items.user_id)`,
        at - r.readItemDays * day,
      ).changes;
      const unreadStates = db.run(
        `DELETE FROM user_items WHERE read=0 AND starred=0 AND published_at < ? AND item_id NOT IN (SELECT item_id FROM item_tags WHERE item_tags.user_id = user_items.user_id)`,
        at - r.unreadItemDays * day,
      ).changes;
      const orphanItems = `SELECT id FROM items WHERE ingested_at < ? AND NOT EXISTS (SELECT 1 FROM user_items ui WHERE ui.item_id = items.id)`;
      const cutoff = at - Math.min(r.readItemDays, r.unreadItemDays) * day;
      db.run(`DELETE FROM items_fts WHERE rowid IN (${orphanItems})`, cutoff);
      const items = db.run(`DELETE FROM items WHERE id IN (${orphanItems})`, cutoff).changes;
      const orphanSources = db.all<{ id: number }>(
        `SELECT id FROM sources WHERE NOT EXISTS (SELECT 1 FROM subscriptions WHERE source_id = sources.id) AND updated_at < ?`,
        at - r.orphanSourceDays * day,
      );
      for (const s of orphanSources) this.deleteSource(s.id);
      db.run("DELETE FROM sessions WHERE expires_at < ?", at);
      db.run("DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at < ?", at);
      db.run("DELETE FROM jobs WHERE status='failed' AND updated_at < ?", at - 30 * day);
      db.run("DELETE FROM webhook_deliveries WHERE created_at < ?", at - 30 * day);
      db.run("DELETE FROM audit_log WHERE created_at < ?", at - 365 * day);
      return { bodies, readStates, unreadStates, items, sources: orphanSources.length };
    });
  }

  deleteSource(sourceId: number): void {
    const s = this.app.sources.get(sourceId);
    if (s?.websub_state === "active") this.app.queue.enqueue("websub", { sourceId, mode: "unsubscribe" });
    this.app.db.run("DELETE FROM items_fts WHERE rowid IN (SELECT id FROM items WHERE source_id=?)", sourceId);
    this.app.db.run("DELETE FROM sources WHERE id=?", sourceId);
  }

  /** GDPR Art. 20 data portability: everything we hold about a user, secrets excluded. */
  exportUser(userId: number) {
    const db = this.app.db;
    const u = this.app.users.byId(userId)!;
    const savedItems = db.all<any>(
      `SELECT i.id, i.title, i.url, i.author, i.published_at, ui.read, ui.starred, b.html,
              (SELECT GROUP_CONCAT(t.name, ',') FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = i.id AND it.user_id = ui.user_id) tags
       FROM user_items ui JOIN items i ON i.id = ui.item_id LEFT JOIN item_bodies b ON b.item_id = i.id
       WHERE ui.user_id=? AND (ui.starred=1 OR EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = i.id AND it.user_id = ui.user_id)
             OR i.source_id IN (SELECT id FROM sources WHERE owner_user_id=?))`,
      userId,
      userId,
    );
    return {
      exportedAt: new Date().toISOString(),
      user: { id: u.id, email: u.email, timezone: u.timezone, createdAt: new Date(u.created_at).toISOString(), settings: parseJson(u.settings, {}), inboundAddress: this.app.email.addressFor(u.inbound_token) },
      subscriptions: db.all(
        `SELECT sub.id, sub.title, sub.folder, sub.options, s.kind, s.url, s.title source_title, s.config FROM subscriptions sub JOIN sources s ON s.id = sub.source_id WHERE sub.user_id=?`,
        userId,
      ),
      opml: exportOpml(this.app, userId),
      tags: db.all("SELECT name FROM tags WHERE user_id=?", userId),
      rules: db.all("SELECT id, name, kind, query, scope, actions, enabled, match_count, created_at FROM rules WHERE user_id=?", userId),
      outputs: db.all("SELECT id, name, stream, query, mode, created_at FROM outputs WHERE user_id=?", userId),
      webhooks: this.app.webhooks.list(userId),
      digests: db.all("SELECT id, name, cron, timezone, stream, query, email, ai, created_at FROM digests WHERE user_id=?", userId),
      aiCredentials: this.app.ai.listCredentials(userId),
      aiUsage: db.all("SELECT provider, model, task, input_tokens, output_tokens, billed_to, created_at FROM ai_usage WHERE user_id=?", userId),
      uploads: db.all("SELECT filename, mime, size, sha256, created_at FROM uploads WHERE user_id=?", userId),
      pushDevices: db
        .all<{ endpoint: string; user_agent: string | null; created_at: number }>("SELECT endpoint, user_agent, created_at FROM push_subscriptions WHERE user_id=?", userId)
        .map((d) => ({ service: new URL(d.endpoint).host, userAgent: d.user_agent, createdAt: new Date(d.created_at).toISOString() })),
      items: savedItems,
      auditLog: db.all("SELECT action, detail, ip, created_at FROM audit_log WHERE user_id=? ORDER BY id", userId),
    };
  }

  /** GDPR Art. 17 erasure: private sources, items, uploads, keys, sessions; audit rows anonymized. */
  deleteUser(userId: number): void {
    const db = this.app.db;
    for (const u of db.all<{ blob_path: string | null }>("SELECT blob_path FROM uploads WHERE user_id=?", userId)) if (u.blob_path) fs.rmSync(u.blob_path, { force: true });
    db.tx(() => {
      for (const s of db.all<{ id: number }>("SELECT id FROM sources WHERE owner_user_id=?", userId)) this.deleteSource(s.id);
      db.run("UPDATE audit_log SET user_id=NULL, ip=NULL WHERE user_id=?", userId);
      db.run("DELETE FROM ai_usage WHERE user_id=?", userId);
      db.run("DELETE FROM users WHERE id=?", userId);
    });
    this.app.rules.invalidate();
    this.app.users.audit(null, "user.deleted", { userId });
  }

  /** Takedown / abuse: block a domain or URL prefix, stop fetching, remove stored copies. */
  block(pattern: string, reason?: string): { sources: number; items: number } {
    const p = pattern.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (!p) throw new Error("empty pattern");
    const db = this.app.db;
    db.run("INSERT OR IGNORE INTO blocklist(pattern, reason, created_at) VALUES (?,?,?)", p, reason ?? null, now());
    const like = [`%://${p}%`, `%.${p}/%`, `%://${p}`];
    const sources = db.run(`UPDATE sources SET status='blocked', last_error=? WHERE url LIKE ? OR url LIKE ? OR url LIKE ?`, `blocked: ${reason ?? "policy"}`, ...like).changes;
    const ids = db.all<{ id: number }>(`SELECT id FROM items WHERE url LIKE ? OR url LIKE ? OR url LIKE ?`, ...like).map((r) => r.id);
    db.tx(() => {
      for (const id of ids) {
        db.run("DELETE FROM items_fts WHERE rowid=?", id);
        db.run("DELETE FROM items WHERE id=?", id);
      }
    });
    this.app.pipeline.invalidateBlocklist();
    this.app.users.audit(null, "blocklist.add", { pattern: p, reason, sources, items: ids.length });
    return { sources, items: ids.length };
  }
}
