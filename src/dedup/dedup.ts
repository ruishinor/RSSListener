import type { Db } from "../db/db.js";
import { tokenize } from "../normalize/text.js";
import { bands, fromHex, hamming, jaccard, shingles, simhash, toHex } from "./simhash.js";

/**
 * Server-side deduplication.
 *   duplicate → same story, same text (syndication, wire copy, URL variants): hidden from a
 *               user who already has a copy of that cluster.
 *   related   → same story, different text (another outlet's take): grouped, still visible.
 *   unique    → new cluster.
 */

export type DedupKind = "unique" | "duplicate" | "related";

export interface DedupInput {
  sourceId: number;
  canonicalUrl?: string;
  contentHash: string;
  title: string;
  text: string;
  wordCount: number;
  at: number;
}

export interface DedupDecision {
  kind: DedupKind;
  matchId?: number;
  clusterId?: number;
  reason?: string;
  simhash: string;
  bands: [number, number, number, number];
  titleKey: string;
}

export interface DedupOptions {
  windowDays: number;
  maxHamming: number;
  minWordsForSimhash: number;
  minWordsForHash: number;
  relatedTitleJaccard: number;
}

export const DEFAULT_DEDUP: DedupOptions = {
  windowDays: 7,
  maxHamming: 3,
  minWordsForSimhash: 25,
  minWordsForHash: 8,
  relatedTitleJaccard: 0.6,
};

const TITLE_STOP = new Set([
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "was", "with", "at", "by", "from",
  "as", "it", "its", "this", "that", "be", "after", "new", "how", "why", "what", "says", "say", "de", "la", "le",
  "der", "die", "das", "und", "el", "los", "y", "en",
]);

export function titleTokens(title: string): string[] {
  return [...new Set(tokenize(title).filter((t) => t.length > 1 && !TITLE_STOP.has(t)))];
}

export function fingerprint(title: string, text: string): string {
  const tokens = tokenize(`${title} ${text}`).slice(0, 400);
  return toHex(simhash(shingles(tokens, 3)));
}

export function classify(db: Db, input: DedupInput, opts: DedupOptions = DEFAULT_DEDUP): DedupDecision {
  const hex = fingerprint(input.title, input.text);
  const h = fromHex(hex);
  const b = bands(h);
  const tTokens = titleTokens(input.title);
  const titleKey = tTokens.slice().sort().join(" ");
  const base = { simhash: hex, bands: b, titleKey };
  const since = input.at - opts.windowDays * 86400_000;

  const cluster = (row: { id: number; cluster_id: number | null }) => row.cluster_id ?? row.id;

  // 1. Same canonical URL (aggregators, cross-posted feeds, AMP/mobile variants).
  if (input.canonicalUrl) {
    const row = db.get<{ id: number; cluster_id: number | null }>(
      `SELECT id, cluster_id FROM items WHERE canonical_url=? AND ingested_at > ? ORDER BY id LIMIT 1`,
      input.canonicalUrl,
      input.at - 30 * 86400_000,
    );
    if (row) return { ...base, kind: "duplicate", matchId: row.id, clusterId: cluster(row), reason: "same-url" };
  }

  // 2. Identical normalized text (wire copy under different URLs).
  if (input.wordCount >= opts.minWordsForHash) {
    const row = db.get<{ id: number; cluster_id: number | null }>(
      `SELECT id, cluster_id FROM items WHERE content_hash=? AND ingested_at > ? ORDER BY id LIMIT 1`,
      input.contentHash,
      since,
    );
    if (row) return { ...base, kind: "duplicate", matchId: row.id, clusterId: cluster(row), reason: "same-content" };
  }

  const titleSet = new Set(tTokens);
  let related: { id: number; cluster: number; reason: string } | undefined;

  // 3. Near-duplicates via SimHash LSH (skipped for short texts where SimHash is noisy).
  if (input.wordCount >= opts.minWordsForSimhash) {
    const rows = db.all<{ id: number; cluster_id: number | null; simhash: string; title: string; word_count: number }>(
      `SELECT id, cluster_id, simhash, title, word_count FROM items
       WHERE ingested_at > ? AND (sh0=? OR sh1=? OR sh2=? OR sh3=?) AND simhash IS NOT NULL
       ORDER BY id DESC LIMIT 200`,
      since,
      ...b,
    );
    let best: { row: (typeof rows)[number]; d: number; tj: number } | undefined;
    for (const r of rows) {
      const d = hamming(h, fromHex(r.simhash));
      const tj = jaccard(titleSet, new Set(titleTokens(r.title)));
      const ratio = r.word_count / Math.max(1, input.wordCount);
      if (d <= opts.maxHamming && ratio > 0.6 && ratio < 1.67 && (tj >= 0.3 || d <= 1)) {
        if (!best || d < best.d) best = { row: r, d, tj };
      }
    }
    if (best) {
      return { ...base, kind: "duplicate", matchId: best.row.id, clusterId: cluster(best.row), reason: `near-duplicate:h${best.d}` };
    }
  }

  // 4. Related coverage: strongly overlapping headlines but different text.
  if (tTokens.length >= 3) {
    const match = tTokens
      .slice(0, 12)
      .map((t) => `"${t.replace(/"/g, "")}"`)
      .join(" OR ");
    const rows = db.all<{ id: number; cluster_id: number | null; title: string }>(
      `SELECT i.id, i.cluster_id, i.title FROM items_fts f JOIN items i ON i.id = f.rowid
       WHERE items_fts MATCH ? AND i.ingested_at > ? AND i.source_id != ?
       ORDER BY bm25(items_fts) LIMIT 25`,
      `title : (${match})`,
      since,
      input.sourceId,
    );
    let bestJ = 0;
    for (const r of rows) {
      const other = new Set(titleTokens(r.title));
      const j = jaccard(titleSet, other);
      // Outlets often extend a headline ("…, critics warn"): accept a high overlap
      // coefficient too, but only with ≥3 shared meaningful words and some Jaccard floor.
      let shared = 0;
      for (const t of titleSet) if (other.has(t)) shared++;
      const overlap = shared / Math.max(1, Math.min(titleSet.size, other.size));
      const ok = j >= opts.relatedTitleJaccard || (shared >= 3 && overlap >= 0.8 && j >= 0.4);
      if (ok && j > bestJ) {
        bestJ = j;
        related = { id: r.id, cluster: cluster(r), reason: `related-title:j${j.toFixed(2)}` };
      }
    }
  }
  if (related) return { ...base, kind: "related", matchId: related.id, clusterId: related.cluster, reason: related.reason };
  return { ...base, kind: "unique" };
}
