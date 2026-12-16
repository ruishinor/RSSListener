import { Cron } from "croner";
import { escapeAttribute, escapeText } from "entities";
import type { App } from "../app.js";
import { now } from "../db/db.js";
import { parseQuery } from "../query/ast.js";
import type { ItemSummary } from "../items.js";

export interface DigestRow {
  id: number;
  user_id: number;
  name: string;
  cron: string;
  timezone: string;
  stream: string;
  query: string;
  email: string | null;
  ai: number;
  max_items: number;
  enabled: number;
  last_sent_at: number | null;
  next_run_at: number | null;
  created_at: number;
}

export function nextRun(cron: string, timezone: string, from = new Date()): number | null {
  const c = new Cron(cron, { timezone, paused: true });
  const n = c.nextRun(from);
  c.stop();
  return n ? n.getTime() : null;
}

/** Scheduled email digests of a stream/query, optionally with an AI-written overview. */
export class Digests {
  constructor(private app: App) {}

  create(userId: number, input: { name: string; cron: string; timezone?: string; stream?: string; query?: string; email?: string; ai?: boolean; maxItems?: number }): DigestRow {
    parseQuery(input.query ?? "");
    const tz = input.timezone ?? this.app.users.byId(userId)?.timezone ?? "UTC";
    const next = nextRun(input.cron, tz);
    if (!next) throw new Error("cron expression never fires");
    const r = this.app.db.run(
      `INSERT INTO digests(user_id, name, cron, timezone, stream, query, email, ai, max_items, next_run_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      userId,
      input.name,
      input.cron,
      tz,
      input.stream ?? "all",
      input.query ?? "is:unread",
      input.email ?? null,
      input.ai ? 1 : 0,
      Math.min(Math.max(input.maxItems ?? 30, 1), 200),
      next,
      now(),
    );
    return this.app.db.get<DigestRow>("SELECT * FROM digests WHERE id=?", r.lastInsertRowid)!;
  }

  list(userId: number): DigestRow[] {
    return this.app.db.all<DigestRow>("SELECT * FROM digests WHERE user_id=? ORDER BY id", userId);
  }

  remove(userId: number, id: number): void {
    this.app.db.run("DELETE FROM digests WHERE id=? AND user_id=?", id, userId);
  }

  scheduleDue(): number {
    const due = this.app.db.all<DigestRow>("SELECT * FROM digests WHERE enabled=1 AND next_run_at <= ?", now());
    for (const d of due) {
      this.app.queue.enqueue("digest", { digestId: d.id }, { dedupeKey: `digest:${d.id}`, maxAttempts: 3 });
      this.app.db.run("UPDATE digests SET next_run_at=? WHERE id=?", nextRun(d.cron, d.timezone, new Date(now() + 1000)), d.id);
    }
    return due.length;
  }

  collect(d: DigestRow): ItemSummary[] {
    const since = d.last_sent_at ? ` after:${new Date(d.last_sent_at).toISOString()}` : " newer:1d";
    return this.app.items.list(d.user_id, { stream: d.stream, query: `${d.query}${since}`, limit: d.max_items }).items;
  }

  async send(digestId: number): Promise<void> {
    const d = this.app.db.get<DigestRow>("SELECT * FROM digests WHERE id=?", digestId);
    if (!d || !d.enabled) return;
    const user = this.app.users.byId(d.user_id);
    if (!user) return;
    const items = this.collect(d);
    if (!items.length) {
      this.app.db.run("UPDATE digests SET last_sent_at=? WHERE id=?", now(), d.id);
      return;
    }
    let overview = "";
    if (d.ai) {
      try {
        overview = (await this.app.ai.digest(d.user_id, items.map((i) => i.id))).content;
      } catch {
        overview = "";
      }
    }
    const html = renderDigest(d.name, items, overview, this.app.cfg.publicUrl);
    await this.app.mailer.send({
      to: d.email ?? user.email,
      subject: `${d.name}: ${items.length} new ${items.length === 1 ? "story" : "stories"}`,
      html,
      text: items.map((i) => `• ${i.title}\n  ${i.url ?? ""}`).join("\n"),
      headers: { "List-Unsubscribe": `<${this.app.cfg.publicUrl}/?view=settings&tab=digests>` },
    });
    this.app.db.run("UPDATE digests SET last_sent_at=? WHERE id=?", now(), d.id);
    this.app.webhooks.emit(d.user_id, "digest.ready", { digest: { id: d.id, name: d.name }, items: items.map((i) => ({ id: i.id, title: i.title, url: i.url })) });
  }
}

export function renderDigest(name: string, items: ItemSummary[], overview: string, publicUrl: string): string {
  const groups = new Map<string, ItemSummary[]>();
  for (const i of items) {
    const k = i.folder ?? i.sourceTitle;
    groups.set(k, [...(groups.get(k) ?? []), i]);
  }
  const sections = [...groups]
    .map(
      ([g, list]) => `<h3 style="font:600 14px system-ui;color:#555;text-transform:uppercase;letter-spacing:.04em;margin:24px 0 8px">${escapeText(g)}</h3>
${list
  .map(
    (i) => `<div style="margin:0 0 14px">
  <a href="${escapeAttribute(i.url ?? `${publicUrl}/?item=${i.id}`)}" style="font:600 16px system-ui;color:#1a56db;text-decoration:none">${escapeText(i.title)}</a>
  <div style="font:12px system-ui;color:#777">${escapeText(i.sourceTitle)}${i.related ? ` · ${i.related} related` : ""}</div>
  <div style="font:14px/1.45 system-ui;color:#222">${escapeText(i.summary ?? "")}</div>
</div>`,
  )
  .join("\n")}`,
    )
    .join("\n");
  const ov = overview
    ? `<div style="background:#f5f7fb;border-radius:8px;padding:12px 16px;font:14px/1.5 system-ui;white-space:pre-wrap">${escapeText(overview)}</div>`
    : "";
  return `<!doctype html><html><body style="max-width:640px;margin:auto;padding:16px">
<h1 style="font:700 22px system-ui">${escapeText(name)}</h1>${ov}${sections}
<p style="font:12px system-ui;color:#999;margin-top:32px"><a href="${escapeAttribute(publicUrl)}">Open RSSListener</a></p>
</body></html>`;
}
