import type { Db } from "../db/db.js";
import { now, parseJson } from "../db/db.js";
import type { ItemKind, NormalizedItem, RawEntry, SourceRow, UserSettings } from "../core/types.js";
import { classify, type DedupDecision } from "../dedup/dedup.js";
import type { Queue } from "../jobs/queue.js";
import { log } from "../log.js";
import { metrics } from "../metrics.js";
import { parseDate } from "../normalize/dates.js";
import { normalizeEntry } from "../normalize/normalizer.js";
import { hostOf } from "../normalize/urls.js";
import type { RuleEngine, SubscriberInfo } from "../rules/engine.js";

export type IngestVia = "poll" | "websub" | "push" | "email" | "upload" | "save" | "webpage" | "backfill";

export interface IngestOptions {
  via: IngestVia;
  receivedAt?: number;
  feedLang?: string;
  siteUrl?: string;
  feedUrl?: string;
  defaultKind?: ItemKind;
  /** First fetch of a new source: apply state rules but do not fire webhooks/emails for old items. */
  initial?: boolean;
}

export interface IngestStats {
  new: number;
  updated: number;
  duplicates: number;
  related: number;
  skipped: number;
  itemIds: number[];
}

interface SubRow {
  user_id: number;
  folder: string | null;
  options: string;
  settings: string;
}

export class Pipeline {
  private blockCache?: { at: number; patterns: string[] };

  constructor(
    private db: Db,
    private rules: RuleEngine,
    private queue: Queue,
  ) {}

  private blocked(url: string | undefined): boolean {
    if (!url) return false;
    if (!this.blockCache || this.blockCache.at < now() - 60_000) {
      this.blockCache = { at: now(), patterns: this.db.all<{ pattern: string }>("SELECT pattern FROM blocklist").map((r) => r.pattern.toLowerCase()) };
    }
    if (!this.blockCache.patterns.length) return false;
    const host = hostOf(url) ?? "";
    const lower = url.toLowerCase();
    return this.blockCache.patterns.some((p) => host === p || host.endsWith("." + p) || lower.startsWith(p));
  }

  invalidateBlocklist(): void {
    this.blockCache = undefined;
  }

  ingest(source: SourceRow, entries: RawEntry[], opts: IngestOptions): IngestStats {
    const stats: IngestStats = { new: 0, updated: 0, duplicates: 0, related: 0, skipped: 0, itemIds: [] };
    const receivedAt = opts.receivedAt ?? now();
    // Oldest first so the earliest copy of a story becomes the cluster head.
    const ordered = entries
      .slice(0, 500)
      .map((e, idx) => ({ e, t: parseDate(e.published) ?? parseDate(e.updated) ?? receivedAt - idx }))
      .sort((a, b) => a.t - b.t)
      .map((x) => x.e);
    for (const raw of ordered) {
      const stop = metrics.stageSeconds.startTimer({ stage: "normalize" });
      let item: NormalizedItem | null;
      try {
        item = normalizeEntry(raw, {
          feedUrl: opts.feedUrl ?? source.url,
          siteUrl: opts.siteUrl ?? source.site_url ?? undefined,
          sourceKind: source.kind,
          feedLang: opts.feedLang,
          fetchedAt: receivedAt,
          defaultKind: opts.defaultKind,
        });
      } catch (e) {
        log.warn({ source: source.id, err: (e as Error).message }, "normalize failed");
        item = null;
      }
      stop();
      if (!item || this.blocked(item.url)) {
        stats.skipped++;
        continue;
      }
      try {
        const r = this.storeItem(source, item, opts, receivedAt);
        if (r === "updated") stats.updated++;
        else if (r === "unchanged") stats.skipped++;
        else {
          stats.new++;
          stats.itemIds.push(r.id);
          if (r.dedup.kind === "duplicate") stats.duplicates++;
          if (r.dedup.kind === "related") stats.related++;
        }
      } catch (e) {
        log.error({ source: source.id, guid: item.guid, err: (e as Error).message }, "store failed");
        stats.skipped++;
      }
    }
    if (stats.new) metrics.itemsIngested.inc({ kind: source.kind }, stats.new);
    return stats;
  }

  private storeItem(
    source: SourceRow,
    item: NormalizedItem,
    opts: IngestOptions,
    receivedAt: number,
  ): "updated" | "unchanged" | { id: number; dedup: DedupDecision } {
    const db = this.db;
    const existing = db.get<{ id: number; content_hash: string }>(
      "SELECT id, content_hash FROM items WHERE source_id=? AND guid=?",
      source.id,
      item.guid,
    );
    if (existing) {
      if (existing.content_hash === item.contentHash) return "unchanged";
      // Edited upstream: update in place; never re-notify or create a new unread item.
      db.tx(() => {
        db.run(
          `UPDATE items SET title=?, author=?, summary=?, url=?, canonical_url=?, image_url=?, enclosures=?, categories=?, word_count=?, content_hash=?, updated_at=? WHERE id=?`,
          item.title,
          item.author,
          item.summary,
          item.url,
          item.canonicalUrl,
          item.imageUrl,
          JSON.stringify(item.enclosures),
          JSON.stringify(item.categories),
          item.wordCount,
          item.contentHash,
          item.updatedAt ?? receivedAt,
          existing.id,
        );
        db.run("UPDATE item_bodies SET html=?, text=? WHERE item_id=?", item.html, item.text, existing.id);
        db.run("DELETE FROM items_fts WHERE rowid=?", existing.id);
        db.run("INSERT INTO items_fts(rowid, title, author, body, url) VALUES (?,?,?,?,?)", existing.id, item.title, item.author ?? "", item.text, item.url ?? "");
      });
      return "updated";
    }

    const stopDedup = metrics.stageSeconds.startTimer({ stage: "dedup" });
    const dedup = classify(db, {
      sourceId: source.id,
      canonicalUrl: item.canonicalUrl,
      contentHash: item.contentHash,
      title: item.title,
      text: item.text,
      wordCount: item.wordCount,
      at: receivedAt,
    });
    stopDedup();
    metrics.dedup.inc({ kind: dedup.kind });

    const stopStore = metrics.stageSeconds.startTimer({ stage: "store" });
    const subscribers = new Map<number, SubscriberInfo>();
    const id = db.tx(() => {
      const r = db.run(
        `INSERT INTO items(source_id, guid, url, canonical_url, title, author, summary, kind, lang, image_url, enclosures, categories, meta,
           word_count, published_at, updated_at, ingested_at, content_hash, simhash, sh0, sh1, sh2, sh3, title_key, cluster_id, duplicate_of, dedup_reason)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        source.id,
        item.guid,
        item.url,
        item.canonicalUrl,
        item.title,
        item.author,
        item.summary,
        item.kind,
        item.lang,
        item.imageUrl,
        JSON.stringify(item.enclosures),
        JSON.stringify(item.categories),
        JSON.stringify(item.meta),
        item.wordCount,
        item.publishedAt,
        item.updatedAt,
        receivedAt,
        item.contentHash,
        dedup.simhash,
        ...dedup.bands,
        dedup.titleKey,
        dedup.clusterId ?? null,
        dedup.kind === "duplicate" ? dedup.matchId : null,
        dedup.reason ?? null,
      );
      const itemId = r.lastInsertRowid;
      if (!dedup.clusterId) db.run("UPDATE items SET cluster_id=? WHERE id=?", itemId, itemId);
      db.run("INSERT INTO item_bodies(item_id, html, text) VALUES (?,?,?)", itemId, item.html, item.text);
      db.run(
        "INSERT INTO items_fts(rowid, title, author, body, url) VALUES (?,?,?,?,?)",
        itemId,
        item.title,
        item.author ?? "",
        item.text,
        item.url ?? "",
      );

      // Fan-out on write: per-user state rows, with per-user duplicate hiding.
      const clusterId = dedup.clusterId ?? itemId;
      const subs = db.all<SubRow>(
        `SELECT s.user_id, s.folder, s.options, u.settings FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE s.source_id=?`,
        source.id,
      );
      for (const s of subs) {
        const mode = parseJson<{ dedup?: string }>(s.options, {}).dedup ?? parseJson<UserSettings>(s.settings, {}).dedup ?? "near";
        let hide = false;
        if (dedup.kind === "duplicate" && mode !== "off") {
          const exactOnly = mode === "exact";
          const isExact = dedup.reason === "same-url" || dedup.reason === "same-content";
          if (!exactOnly || isExact) {
            hide = !!db.get(
              `SELECT 1 FROM user_items ui JOIN items i ON i.id = ui.item_id WHERE ui.user_id=? AND i.cluster_id=? AND i.id != ? LIMIT 1`,
              s.user_id,
              clusterId,
              itemId,
            );
          }
        }
        db.run(
          `INSERT OR IGNORE INTO user_items(user_id, item_id, source_id, published_at, origin, hidden, hidden_reason, created_at)
           VALUES (?,?,?,?,?,?,?,?)`,
          s.user_id,
          itemId,
          source.id,
          item.publishedAt,
          "sub",
          hide ? 1 : 0,
          hide ? `duplicate:${dedup.reason}:${dedup.matchId}` : null,
          receivedAt,
        );
        subscribers.set(s.user_id, { folder: s.folder, hiddenDup: hide });
        if (parseJson<{ fullText?: boolean }>(s.options, {}).fullText && item.url) {
          this.queue.enqueue("fulltext", { itemId }, { dedupeKey: `fulltext:${itemId}`, priority: 1 });
        }
      }
      return itemId;
    });
    stopStore();

    const stopRules = metrics.stageSeconds.startTimer({ stage: "rules" });
    const clusterId = dedup.clusterId ?? id;
    try {
      this.rules.evaluateItem({
        itemId: id,
        clusterId,
        publicSource: source.owner_user_id === null,
        subscribers,
        allowSideEffects: !opts.initial,
        item: {
          id,
          title: item.title,
          author: item.author,
          text: item.text,
          url: item.url,
          sourceId: source.id,
          sourceTitle: source.title,
          kind: item.kind,
          lang: item.lang,
          publishedAt: item.publishedAt,
          imageUrl: item.imageUrl,
          enclosureTypes: item.enclosures.map((e) => e.type ?? ""),
          read: false,
          starred: false,
        },
      });
    } catch (e) {
      log.error({ item: id, err: (e as Error).message }, "rule evaluation failed");
    }
    stopRules();
    metrics.ingestLatency.observe({ via: opts.via }, (now() - receivedAt) / 1000);
    return { id, dedup };
  }

  /** Give a new subscriber the source's recent items immediately (no refetch needed). */
  backfill(userId: number, sourceId: number, limit = 50): number {
    const db = this.db;
    const rows = db.all<{ id: number; published_at: number; cluster_id: number }>(
      "SELECT id, published_at, cluster_id FROM items WHERE source_id=? ORDER BY published_at DESC LIMIT ?",
      sourceId,
      limit,
    );
    let n = 0;
    db.tx(() => {
      for (const r of rows) {
        n += db.run(
          `INSERT OR IGNORE INTO user_items(user_id, item_id, source_id, published_at, origin, created_at) VALUES (?,?,?,?,?,?)`,
          userId,
          r.id,
          sourceId,
          r.published_at,
          "sub",
          now(),
        ).changes;
      }
      // Monitor-origin rows for these items become regular subscription items.
      db.run("UPDATE user_items SET origin='sub' WHERE user_id=? AND source_id=? AND origin='monitor'", userId, sourceId);
    });
    return n;
  }
}
