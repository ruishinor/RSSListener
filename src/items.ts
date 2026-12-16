import type { App } from "./app.js";
import { now, parseJson } from "./db/db.js";
import type { Enclosure } from "./core/types.js";
import { parseQuery, QueryError, type Node } from "./query/ast.js";
import { compileSql, mentionsHidden } from "./query/sql.js";
import { tagItem, untagItem } from "./rules/engine.js";
import { rewriteMediaUrls } from "./normalize/sanitize.js";

/**
 * Streams are query shortcuts: all | starred | unread | feed:<id> | folder:<name> | tag:<name>
 * | rule:<id> | kind:<kind>. Any stream can be refined with a query in the same language.
 */
export interface ListParams {
  stream?: string;
  query?: string;
  unreadOnly?: boolean;
  limit?: number;
  /** Opaque cursor from a previous page. */
  cursor?: string;
  order?: "newest" | "oldest";
  includeHidden?: boolean;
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

export function streamToQuery(stream: string | undefined): string {
  if (!stream || stream === "all") return "";
  if (stream === "starred" || stream === "saved") return "is:starred";
  if (stream === "unread") return "is:unread";
  const m = stream.match(/^(feed|folder|tag|rule|kind):(.+)$/);
  if (m) return `${m[1]}:"${m[2].replace(/"/g, "")}"`;
  throw new QueryError(`unknown stream ${stream}`);
}

export class Items {
  constructor(private app: App) {}

  private get db() {
    return this.app.db;
  }

  parse(stream: string | undefined, query: string | undefined): Node {
    const parts = [streamToQuery(stream), query ?? ""].filter((s) => s.trim());
    return parseQuery(parts.map((p) => `(${p})`).join(" "));
  }

  list(userId: number, p: ListParams): { items: ItemSummary[]; cursor?: string } {
    const ast = this.parse(p.stream, p.query);
    const compiled = compileSql(ast, userId);
    const limit = Math.min(Math.max(p.limit ?? 50, 1), 500);
    const conds = ["ui.user_id = ?", compiled.where];
    const params: Array<string | number> = [userId, ...compiled.params];
    if (!p.includeHidden && !mentionsHidden(ast)) conds.push("ui.hidden = 0");
    if (!p.stream?.startsWith("rule:") && !/\brule:/.test(p.query ?? "")) conds.push("ui.origin != 'monitor'");
    if (p.unreadOnly) conds.push("ui.read = 0");
    const asc = p.order === "oldest";
    if (p.cursor) {
      const [ts, id] = p.cursor.split(":").map(Number);
      if (Number.isFinite(ts) && Number.isFinite(id)) {
        conds.push(asc ? "(ui.published_at > ? OR (ui.published_at = ? AND ui.item_id > ?))" : "(ui.published_at < ? OR (ui.published_at = ? AND ui.item_id < ?))");
        params.push(ts, ts, id);
      }
    }
    const rows = this.db.all<any>(
      `SELECT i.id, i.source_id, COALESCE(sub.title, NULLIF(s.title, ''), s.url) source_title, s.icon_url, sub.folder,
              i.title, i.url, i.author, i.summary, i.kind, i.lang, i.image_url, i.published_at, i.enclosures, i.cluster_id, i.dedup_reason,
              ui.read, ui.starred, ui.hidden, ui.hidden_reason
       FROM user_items ui
       JOIN items i ON i.id = ui.item_id
       JOIN sources s ON s.id = i.source_id
       LEFT JOIN subscriptions sub ON sub.user_id = ui.user_id AND sub.source_id = i.source_id
       WHERE ${conds.join(" AND ")}
       ORDER BY ui.published_at ${asc ? "ASC" : "DESC"}, ui.item_id ${asc ? "ASC" : "DESC"}
       LIMIT ?`,
      ...params,
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const ids = page.map((r) => r.id);
    const tags = this.tagsFor(userId, ids);
    const related = this.relatedCounts(userId, page.map((r) => r.cluster_id).filter(Boolean));
    const items = page.map((r) => this.toSummary(r, tags.get(r.id) ?? [], related.get(r.cluster_id) ?? 0));
    const last = page[page.length - 1];
    return { items, cursor: rows.length > limit && last ? `${last.published_at}:${last.id}` : undefined };
  }

  count(userId: number, stream?: string, query?: string): number {
    const ast = this.parse(stream, query);
    const c = compileSql(ast, userId);
    return (
      this.db.get<{ n: number }>(
        `SELECT COUNT(*) n FROM user_items ui JOIN items i ON i.id = ui.item_id WHERE ui.user_id=? AND ui.hidden=0 AND ${c.where}`,
        userId,
        ...c.params,
      )?.n ?? 0
    );
  }

  private toSummary(r: any, tags: string[], relatedCount: number): ItemSummary {
    return {
      id: r.id,
      sourceId: r.source_id,
      sourceTitle: r.source_title,
      sourceIcon: r.icon_url,
      folder: r.folder,
      title: r.title,
      url: r.url,
      author: r.author,
      summary: r.summary,
      kind: r.kind,
      lang: r.lang,
      imageUrl: r.image_url,
      publishedAt: r.published_at,
      read: !!r.read,
      starred: !!r.starred,
      hidden: !!r.hidden,
      hiddenReason: r.hidden_reason,
      clusterId: r.cluster_id,
      related: relatedCount,
      dedupReason: r.dedup_reason,
      enclosures: parseJson<Enclosure[]>(r.enclosures, []),
      tags,
    };
  }

  private tagsFor(userId: number, ids: number[]): Map<number, string[]> {
    const out = new Map<number, string[]>();
    if (!ids.length) return out;
    const rows = this.db.all<{ item_id: number; name: string }>(
      `SELECT it.item_id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.user_id=? AND it.item_id IN (${ids.map(() => "?").join(",")})`,
      userId,
      ...ids,
    );
    for (const r of rows) out.set(r.item_id, [...(out.get(r.item_id) ?? []), r.name]);
    return out;
  }

  /** Number of other visible items in the same story cluster for this user. */
  private relatedCounts(userId: number, clusterIds: number[]): Map<number, number> {
    const out = new Map<number, number>();
    const uniq = [...new Set(clusterIds)];
    if (!uniq.length) return out;
    const rows = this.db.all<{ cluster_id: number; n: number }>(
      `SELECT i.cluster_id, COUNT(*) n FROM user_items ui JOIN items i ON i.id = ui.item_id
       WHERE ui.user_id=? AND i.cluster_id IN (${uniq.map(() => "?").join(",")}) GROUP BY i.cluster_id`,
      userId,
      ...uniq,
    );
    for (const r of rows) out.set(r.cluster_id, Math.max(0, r.n - 1));
    return out;
  }

  get(userId: number, itemId: number, opts: { proxy?: boolean } = {}) {
    const row = this.db.get<any>(
      `SELECT i.*, b.html, b.full_html, ui.read, ui.starred, ui.hidden, ui.hidden_reason,
              COALESCE(sub.title, NULLIF(s.title, ''), s.url) source_title, s.icon_url, s.site_url, sub.folder
       FROM user_items ui JOIN items i ON i.id = ui.item_id JOIN sources s ON s.id = i.source_id
       LEFT JOIN item_bodies b ON b.item_id = i.id
       LEFT JOIN subscriptions sub ON sub.user_id = ui.user_id AND sub.source_id = i.source_id
       WHERE ui.user_id=? AND ui.item_id=?`,
      userId,
      itemId,
    );
    if (!row) return undefined;
    const proxy = opts.proxy ?? this.app.proxy.enabledFor(userId);
    const rw = (html: string | null) => (html && proxy ? rewriteMediaUrls(html, (u) => this.app.proxy.url(u)) : html);
    const related = row.cluster_id
      ? this.db.all<any>(
          `SELECT i.id, i.title, i.url, i.published_at, i.dedup_reason, COALESCE(sub.title, s.title) source_title, ui.hidden
           FROM user_items ui JOIN items i ON i.id = ui.item_id JOIN sources s ON s.id = i.source_id
           LEFT JOIN subscriptions sub ON sub.user_id = ui.user_id AND sub.source_id = i.source_id
           WHERE ui.user_id=? AND i.cluster_id=? AND i.id != ? ORDER BY i.published_at LIMIT 20`,
          userId,
          row.cluster_id,
          itemId,
        )
      : [];
    const enrichments = this.db.all<{ task: string; content: string; provider: string; model: string | null; created_at: number }>(
      "SELECT task, content, provider, model, created_at FROM enrichments WHERE item_id=? AND (user_id IS NULL OR user_id=?) ORDER BY created_at DESC",
      itemId,
      userId,
    );
    const matchedRules = this.db.all<{ id: number; name: string }>(
      "SELECT r.id, r.name FROM rule_fires f JOIN rules r ON r.id=f.rule_id WHERE f.item_id=? AND r.user_id=?",
      itemId,
      userId,
    );
    const encl = parseJson<Enclosure[]>(row.enclosures, []).map((e) => ({ ...e, proxiedUrl: proxy && !e.type?.includes("youtube") ? this.app.proxy.url(e.url) : e.url }));
    return {
      ...this.toSummary(row, this.tagsFor(userId, [itemId]).get(itemId) ?? [], related.length),
      enclosures: encl,
      imageUrl: row.image_url && proxy ? this.app.proxy.url(row.image_url) : row.image_url,
      html: rw(row.html) ?? "",
      fullHtml: rw(row.full_html),
      siteUrl: row.site_url,
      meta: parseJson<Record<string, unknown>>(row.meta, {}),
      categories: parseJson<string[]>(row.categories, []),
      wordCount: row.word_count,
      ingestedAt: row.ingested_at,
      relatedItems: related.map((r) => ({ id: r.id, title: r.title, url: r.url, publishedAt: r.published_at, sourceTitle: r.source_title, duplicate: !!r.hidden, reason: r.dedup_reason })),
      enrichments,
      matchedRules,
    };
  }

  /** Update read/starred/hidden flags; returns the number of items changed. */
  setState(userId: number, itemIds: number[], patch: { read?: boolean; starred?: boolean; hidden?: boolean }): number {
    if (!itemIds.length) return 0;
    const t = now();
    const sets: string[] = [];
    const vals: Array<number | string | null> = [];
    if (patch.read !== undefined) sets.push("read=?", "read_at=?") && vals.push(patch.read ? 1 : 0, patch.read ? t : null);
    if (patch.starred !== undefined) sets.push("starred=?", "starred_at=?") && vals.push(patch.starred ? 1 : 0, patch.starred ? t : null);
    if (patch.hidden !== undefined) sets.push("hidden=?", "hidden_reason=?") && vals.push(patch.hidden ? 1 : 0, patch.hidden ? "user" : null);
    if (!sets.length) return 0;
    let n = 0;
    this.db.tx(() => {
      for (const id of itemIds) n += this.db.run(`UPDATE user_items SET ${sets.join(", ")} WHERE user_id=? AND item_id=?`, ...vals, userId, id).changes;
    });
    return n;
  }

  /** Mark everything in a stream (optionally older than a timestamp) as read. */
  markAllRead(userId: number, stream?: string, query?: string, olderThan?: number): number {
    const ast = this.parse(stream, query);
    const c = compileSql(ast, userId);
    const conds = ["ui.user_id=?", "ui.read=0", c.where];
    const params: Array<string | number> = [userId, ...c.params];
    if (olderThan) {
      conds.push("ui.published_at <= ?");
      params.push(olderThan);
    }
    return this.db.run(
      `UPDATE user_items SET read=1, read_at=? WHERE user_id=? AND item_id IN (
         SELECT ui.item_id FROM user_items ui JOIN items i ON i.id = ui.item_id WHERE ${conds.join(" AND ")})`,
      now(),
      userId,
      ...params,
    ).changes;
  }

  tag(userId: number, itemId: number, tag: string, add = true): void {
    if (add) tagItem(this.db, userId, itemId, tag);
    else untagItem(this.db, userId, itemId, tag);
  }

  /** Sidebar counts: per subscription, folder, tag, monitor. */
  counts(userId: number) {
    const bySource = this.db.all<{ source_id: number; n: number }>(
      "SELECT source_id, COUNT(*) n FROM user_items WHERE user_id=? AND read=0 AND hidden=0 AND origin='sub' GROUP BY source_id",
      userId,
    );
    const starred = this.db.get<{ n: number }>("SELECT COUNT(*) n FROM user_items WHERE user_id=? AND starred=1", userId)?.n ?? 0;
    const byTag = this.db.all<{ name: string; n: number }>(
      `SELECT t.name, COUNT(ui.item_id) n FROM tags t
       LEFT JOIN item_tags it ON it.tag_id = t.id
       LEFT JOIN user_items ui ON ui.user_id = t.user_id AND ui.item_id = it.item_id AND ui.read = 0 AND ui.hidden = 0
       WHERE t.user_id=? GROUP BY t.id ORDER BY t.name`,
      userId,
    );
    const byRule = this.db.all<{ id: number; n: number }>(
      `SELECT r.id, COUNT(ui.item_id) n FROM rules r
       LEFT JOIN rule_fires f ON f.rule_id = r.id
       LEFT JOIN user_items ui ON ui.user_id = r.user_id AND ui.item_id = f.item_id AND ui.read = 0 AND ui.hidden = 0
       WHERE r.user_id=? GROUP BY r.id`,
      userId,
    );
    return {
      total: bySource.reduce((s, r) => s + r.n, 0),
      starred,
      sources: Object.fromEntries(bySource.map((r) => [r.source_id, r.n])),
      tags: Object.fromEntries(byTag.map((r) => [r.name, r.n])),
      rules: Object.fromEntries(byRule.map((r) => [r.id, r.n])),
    };
  }
}
