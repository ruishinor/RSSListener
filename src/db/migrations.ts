import type { Db } from "./db.js";

/**
 * Forward-only migrations. Each entry runs once inside a transaction and bumps user_version.
 * Hot metadata (items, user_items) is kept separate from cold bodies (item_bodies) and the
 * search index (items_fts) so retention and scale-out can treat them differently.
 */
const MIGRATIONS: string[] = [
  /* 1: core schema */ `
CREATE TABLE users(
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  inbound_token TEXT NOT NULL UNIQUE,
  settings TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE sessions(
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);
CREATE TABLE api_tokens(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'api',
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE sources(
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  site_url TEXT,
  description TEXT,
  icon_url TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  etag TEXT,
  last_modified TEXT,
  tier TEXT NOT NULL DEFAULT 'normal',
  fetch_interval_s INTEGER NOT NULL DEFAULT 1800,
  min_interval_s INTEGER,
  next_fetch_at INTEGER NOT NULL DEFAULT 0,
  last_fetch_at INTEGER,
  last_success_at INTEGER,
  last_status INTEGER,
  error_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  websub_hub TEXT,
  websub_topic TEXT,
  websub_secret TEXT,
  websub_state TEXT,
  websub_lease_until INTEGER,
  push_token TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX sources_due ON sources(status, next_fetch_at);
CREATE INDEX sources_owner ON sources(owner_user_id);

CREATE TABLE subscriptions(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  title TEXT,
  folder TEXT,
  options TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, source_id)
);
CREATE INDEX subscriptions_source ON subscriptions(source_id);

CREATE TABLE items(
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  guid TEXT NOT NULL,
  url TEXT,
  canonical_url TEXT,
  title TEXT NOT NULL DEFAULT '',
  author TEXT,
  summary TEXT,
  kind TEXT NOT NULL DEFAULT 'article',
  lang TEXT,
  image_url TEXT,
  enclosures TEXT,
  categories TEXT,
  meta TEXT,
  word_count INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER NOT NULL,
  updated_at INTEGER,
  ingested_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  simhash TEXT,
  sh0 INTEGER, sh1 INTEGER, sh2 INTEGER, sh3 INTEGER,
  title_key TEXT,
  cluster_id INTEGER,
  duplicate_of INTEGER,
  dedup_reason TEXT,
  UNIQUE(source_id, guid)
);
CREATE INDEX items_source_pub ON items(source_id, published_at DESC);
CREATE INDEX items_canon ON items(canonical_url);
CREATE INDEX items_hash ON items(content_hash);
CREATE INDEX items_sh0 ON items(sh0);
CREATE INDEX items_sh1 ON items(sh1);
CREATE INDEX items_sh2 ON items(sh2);
CREATE INDEX items_sh3 ON items(sh3);
CREATE INDEX items_cluster ON items(cluster_id);
CREATE INDEX items_ingested ON items(ingested_at);

CREATE TABLE item_bodies(
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  html TEXT,
  text TEXT,
  full_html TEXT,
  full_text_at INTEGER
);

CREATE VIRTUAL TABLE items_fts USING fts5(
  title, author, body, url,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE user_items(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL,
  published_at INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'sub',
  read INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  hidden_reason TEXT,
  read_at INTEGER,
  starred_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, item_id)
) WITHOUT ROWID;
CREATE INDEX user_items_stream ON user_items(user_id, hidden, read, published_at DESC);
CREATE INDEX user_items_starred ON user_items(user_id, starred, published_at DESC);
CREATE INDEX user_items_source ON user_items(user_id, source_id, read);
CREATE INDEX user_items_item ON user_items(item_id);

CREATE TABLE tags(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  UNIQUE(user_id, name)
);
CREATE TABLE item_tags(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  origin TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  PRIMARY KEY(tag_id, item_id)
);
CREATE INDEX item_tags_item ON item_tags(user_id, item_id);

CREATE TABLE rules(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'filter',
  query TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'subscriptions',
  actions TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  match_count INTEGER NOT NULL DEFAULT 0,
  last_matched_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX rules_user ON rules(user_id);
CREATE TABLE rule_fires(
  rule_id INTEGER NOT NULL REFERENCES rules(id) ON DELETE CASCADE,
  cluster_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  fired_at INTEGER NOT NULL,
  PRIMARY KEY(rule_id, cluster_id)
);
CREATE INDEX rule_fires_item ON rule_fires(item_id);

CREATE TABLE outputs(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  stream TEXT NOT NULL DEFAULT 'all',
  query TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'excerpt',
  limit_n INTEGER NOT NULL DEFAULT 50,
  created_at INTEGER NOT NULL
);

CREATE TABLE webhooks(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '["rule.matched"]',
  enabled INTEGER NOT NULL DEFAULT 1,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_delivery_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE webhook_deliveries(
  id INTEGER PRIMARY KEY,
  webhook_id INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  msg_id TEXT NOT NULL UNIQUE,
  event TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  response_code INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX webhook_deliveries_hook ON webhook_deliveries(webhook_id, created_at DESC);

CREATE TABLE digests(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  stream TEXT NOT NULL DEFAULT 'all',
  query TEXT NOT NULL DEFAULT 'is:unread',
  email TEXT,
  ai INTEGER NOT NULL DEFAULT 0,
  max_items INTEGER NOT NULL DEFAULT 30,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_sent_at INTEGER,
  next_run_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE ai_credentials(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT,
  model TEXT,
  api_key_enc TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE ai_usage(
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  provider TEXT NOT NULL,
  model TEXT,
  task TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  billed_to TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);
CREATE INDEX ai_usage_user ON ai_usage(user_id, created_at);
CREATE TABLE enrichments(
  id INTEGER PRIMARY KEY,
  item_id INTEGER REFERENCES items(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  task TEXT NOT NULL,
  cache_key TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  model TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX enrichments_item ON enrichments(item_id);

CREATE TABLE uploads(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  mime TEXT,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  blob_path TEXT,
  keep_original INTEGER NOT NULL DEFAULT 0,
  delete_after INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE jobs(
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 0,
  run_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'pending',
  dedupe_key TEXT,
  locked_by TEXT,
  locked_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX jobs_dedupe ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending','running');
CREATE INDEX jobs_due ON jobs(status, priority DESC, run_at);

CREATE TABLE audit_log(
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT,
  ip TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_log_user ON audit_log(user_id, created_at);

CREATE TABLE blocklist(
  id INTEGER PRIMARY KEY,
  pattern TEXT NOT NULL UNIQUE,
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE kv(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
);
`,
  /* 2: Web Push subscriptions (one per browser/device) */ `
CREATE TABLE push_subscriptions(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  last_success_at INTEGER,
  failure_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
`,
];

export function migrate(db: Db): void {
  const row = db.raw.prepare("PRAGMA user_version").get() as { user_version: number };
  let version = row.user_version;
  while (version < MIGRATIONS.length) {
    const sql = MIGRATIONS[version];
    db.raw.exec("BEGIN IMMEDIATE");
    try {
      db.raw.exec(sql);
      db.raw.exec(`PRAGMA user_version = ${version + 1}`);
      db.raw.exec("COMMIT");
    } catch (e) {
      db.raw.exec("ROLLBACK");
      throw e;
    }
    version++;
  }
}
