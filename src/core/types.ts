/** Shared domain types: the unified item schema every source is converted into. */

export type ItemKind = "article" | "video" | "podcast" | "post" | "email" | "document" | "change";

export type SourceKind =
  | "feed" // RSS / Atom / JSON Feed (incl. resolved social channels, podcasts, video)
  | "webpage" // page without a feed: selectors, auto-extraction or change detection
  | "bluesky" // Bluesky public AppView adapter
  | "email" // inbound newsletter sender (private)
  | "upload" // uploaded documents (private)
  | "saved" // saved/read-later pages (private)
  | "push"; // generic push webhook source (private)

export interface Enclosure {
  url: string;
  type?: string;
  length?: number;
  /** seconds */
  duration?: number;
  title?: string;
  thumbnail?: string;
}

/** Output of a parser/adapter: loosely typed, source-specific quirks allowed. */
export interface RawEntry {
  guid?: string;
  url?: string;
  title?: string;
  author?: string;
  contentHtml?: string;
  summaryHtml?: string;
  /** Plain text content when the source has no HTML (e.g. social posts). */
  text?: string;
  published?: string | number | Date;
  updated?: string | number | Date;
  categories?: string[];
  enclosures?: Enclosure[];
  imageUrl?: string;
  lang?: string;
  kind?: ItemKind;
  commentsUrl?: string;
  /** Base URL for resolving relative links (xml:base). */
  base?: string;
  meta?: Record<string, unknown>;
}

export interface ParsedFeed {
  format: "rss" | "atom" | "rdf" | "json" | "html" | "adapter";
  title?: string;
  siteUrl?: string;
  description?: string;
  iconUrl?: string;
  lang?: string;
  hubs: string[];
  selfUrl?: string;
  ttlMinutes?: number;
  updatePeriodSeconds?: number;
  podcast?: boolean;
  entries: RawEntry[];
}

/** The unified internal item. */
export interface NormalizedItem {
  guid: string;
  url?: string;
  canonicalUrl?: string;
  title: string;
  author?: string;
  /** Sanitized HTML (media URLs are proxied at render time, not stored proxied). */
  html: string;
  text: string;
  /** Short plain-text excerpt (≤ 300 chars). */
  summary: string;
  kind: ItemKind;
  lang?: string;
  imageUrl?: string;
  enclosures: Enclosure[];
  categories: string[];
  meta: Record<string, unknown>;
  wordCount: number;
  publishedAt: number;
  updatedAt?: number;
  /** sha256 of normalized text — exact duplicate detection. */
  contentHash: string;
}

export interface SourceRow {
  id: number;
  kind: SourceKind;
  url: string;
  key: string;
  owner_user_id: number | null;
  title: string;
  site_url: string | null;
  description: string | null;
  icon_url: string | null;
  config: string;
  state: string;
  status: string;
  etag: string | null;
  last_modified: string | null;
  tier: string;
  fetch_interval_s: number;
  min_interval_s: number | null;
  next_fetch_at: number;
  last_fetch_at: number | null;
  last_success_at: number | null;
  last_status: number | null;
  error_count: number;
  last_error: string | null;
  websub_hub: string | null;
  websub_topic: string | null;
  websub_secret: string | null;
  websub_state: string | null;
  websub_lease_until: number | null;
  push_token: string | null;
  created_at: number;
  updated_at: number;
}

export interface ItemRow {
  id: number;
  source_id: number;
  guid: string;
  url: string | null;
  canonical_url: string | null;
  title: string;
  author: string | null;
  summary: string | null;
  kind: ItemKind;
  lang: string | null;
  image_url: string | null;
  enclosures: string | null;
  categories: string | null;
  meta: string | null;
  word_count: number;
  published_at: number;
  updated_at: number | null;
  ingested_at: number;
  content_hash: string;
  simhash: string | null;
  cluster_id: number | null;
  duplicate_of: number | null;
  dedup_reason: string | null;
}

export interface User {
  id: number;
  email: string;
  is_admin: number;
  timezone: string;
  inbound_token: string;
  settings: string;
  created_at: number;
}

export interface UserSettings {
  /** Hide near-duplicates (default) or only exact duplicates, or disable. */
  dedup?: "off" | "exact" | "near";
  /** Ordered AI provider chain, e.g. ["cred:3", "local", "extractive"]. */
  aiChain?: string[];
  /** Never send content to remote AI providers. */
  aiLocalOnly?: boolean;
  targetLang?: string;
  mediaProxy?: boolean;
  markReadOnScroll?: boolean;
  theme?: "system" | "light" | "dark";
}
