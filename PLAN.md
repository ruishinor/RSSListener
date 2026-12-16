# Plan

This is the engineering plan for RSSListener. [GOAL.md](GOAL.md) holds the product goals and
success criteria. This file covers how they are met, in what order, and what is already
built.

- [1. Architecture](#1-architecture)
- [2. Pipeline stages](#2-pipeline-stages)
- [3. Data model](#3-data-model)
- [4. Key algorithms](#4-key-algorithms)
- [5. Engineering challenges and mitigations](#5-engineering-challenges-and-mitigations)
- [Prior art and what we take from it](#prior-art-and-what-we-take-from-it)
- [6. Gaps in the brief and how they were resolved](#6-gaps-in-the-brief-and-how-they-were-resolved)
- [7. Roadmap and status](#7-roadmap-and-status)
- [8. Testing strategy](#8-testing-strategy)
- [9. Scale-out path](#9-scale-out-path)

---

## 1. Architecture

RSSListener is a **modular monolith**: one TypeScript codebase and one deployable unit, split
into modules with narrow interfaces. Process roles are switched on by flags, so the same
binary can run as `api`, `worker`, `scheduler` or `smtp`, or all of them together (the
default). The modules talk through a durable job queue and a small in-process event bus.
They never reach into each other's tables directly.

```mermaid
flowchart LR
  subgraph Sources
    F[RSS / Atom / JSON Feed]
    W[Web pages<br/>selectors · auto · change]
    E[Email<br/>SMTP · HTTP inbound]
    S[Social<br/>YouTube · Reddit · Mastodon<br/>Bluesky · GitHub · Telegram]
    M[Podcasts / Video]
    U[Uploads<br/>PDF · HTML · MD · EML · OPML]
    P[Push<br/>WebSub · webhooks]
  end

  subgraph Ingestion
    SCH[Tiered scheduler<br/>adaptive intervals] --> Q[(Durable job queue)]
    Q --> FET[Fetcher<br/>conditional GET · SSRF guard<br/>per-host limits · robots]
    FET --> PAR[Parsers & adapters]
    P --> PAR
    E --> PAR
    U --> PAR
  end

  subgraph Processing
    PAR --> NOR[Normalizer<br/>sanitize · canonical URL<br/>strip trackers · lang · media]
    NOR --> DED[Dedup<br/>exact · SimHash LSH<br/>dup vs related]
    DED --> STO[(Hot metadata · cold bodies<br/>FTS5 index)]
    STO --> RUL[Rules & monitors<br/>percolator]
    RUL --> ENR[AI enrichment<br/>built-in · any provider · user keys]
  end

  subgraph Delivery
    STO --> UI[Web UI]
    STO --> API[REST + GReader API]
    STO --> OUT[Output feeds<br/>RSS · Atom · JSON]
    RUL --> WH[Signed webhooks]
    STO --> DIG[Email digests]
    UI --> PRX[Media privacy proxy]
  end
```

### Module map (`src/`)

| Module | Responsibility |
|---|---|
| `config`, `log`, `metrics` | Environment config, structured logging (pino), Prometheus metrics |
| `db/` | SQLite connection (WAL), migrations, transactions |
| `jobs/` | Durable queue (leases, retries with backoff, dead letter, dedupe keys, priorities) and the worker pool |
| `ingest/fetch` | HTTP client: conditional GET, charset decoding, size and time caps, redirects, SSRF-safe DNS pinning, per-host concurrency, `robots.txt` |
| `ingest/parsers` | RSS 0.9x/1.0/2.0, Atom 0.3/1.0, JSON Feed 1.x; lenient XML; namespaces (content, dc, media, itunes, podcast, yt, sy, slash) |
| `ingest/discovery`, `ingest/resolvers` | Turn any URL into a source: feed autodiscovery, platform resolvers, bridge routes |
| `ingest/webpage` | Pages without feeds: CSS-selector extraction, automatic list extraction, text and visual change detection, optional Playwright renderer |
| `ingest/email` | SMTP server and HTTP inbound; per-user addresses; one source per sender |
| `ingest/uploads` | Documents to items (PDF via pdf.js, HTML via Readability, Markdown, text, EML); OPML import |
| `ingest/websub` | WebSub subscriber: discovery, subscribe/verify/renew, signed content delivery |
| `ingest/scheduler` | Tiered, adaptive polling schedule |
| `normalize/` | Sanitizer, URL canonicalizer, HTML-to-text, language detection, item builder, Readability full text |
| `dedup/` | Exact and near-duplicate detection, story clustering |
| `query/` | Query language: parser → AST → (a) SQL + FTS5 compiler, (b) in-memory evaluator, (c) percolator index |
| `rules/` | Rule and monitor evaluation and actions (once per cluster) |
| `pipeline/` | Orchestrates parse → normalize → dedup → store → index → fan-out → rules → enrich |
| `ai/` | Provider-agnostic chain (built-in extractive, OpenAI-compatible APIs, Anthropic API), tasks, caching, budgets, encrypted keys |
| `proxy/` | Signed media proxy with disk cache and range passthrough |
| `delivery/` | Output feeds, webhooks (Standard Webhooks signing), email digests and alerts, Web Push notifications (VAPID, RFC 8291), OPML export, Google Reader API |
| `compliance/` | Retention, data export, account deletion, domain blocklist, audit log |
| `api/` | Fastify HTTP server: auth, REST v1, GReader API, static web UI, security headers |
| `web/` | React progressive web app: three-pane reader (single pane on phones), search, rules, sources, settings; service worker for offline reading, share target and push |

### Process roles

```
rsslistener serve                 # all roles in one process (default)
rsslistener serve --roles=api     # stateless HTTP; scale horizontally
rsslistener serve --roles=worker  # queue consumers (fetch, enrich, deliver)
rsslistener serve --roles=scheduler,smtp
rsslistener user:create --email … --password … [--admin]
rsslistener import-opml --user … file.opml
rsslistener migrate
```

---

## 2. Pipeline stages

Each stage is idempotent and measured. The histogram
`rsslistener_pipeline_stage_seconds{stage}` and the end-to-end latency
`rsslistener_ingest_latency_seconds{via}` (from receipt to available) back success criterion S3.

1. **Acquire**: a poll job (scheduler), a push (WebSub, webhook), an inbound email or an upload.
2. **Decode and parse**: detect the format by sniffing rather than trusting Content-Type;
   decode the charset (HTTP header, then XML declaration, then `<meta>`); parse leniently.
3. **Normalize**: build a `NormalizedItem`. This sanitizes the HTML, makes URLs absolute,
   un-lazies images, strips tracking pixels and `utm_*`/`fbclid`/… parameters, canonicalizes
   the URL, parses dates (and clamps future dates), detects the language, picks a lead image,
   and extracts enclosures, transcripts and chapters.
4. **Dedup**: check (source, guid) to update in place, then canonical URL, then the hash of
   the normalized text, then SimHash LSH candidates classified as *duplicate* or *related*.
5. **Store**: metadata goes to `items` (hot); bodies go to `item_bodies` (cold, purged
   earlier); the text goes to `items_fts` (search).
6. **Fan out**: create a `user_items` row for each subscriber. The per-user duplicate state
   (hidden when the user already has a copy of that story) is decided here, which keeps
   unread counts correct.
7. **Rules and monitors**: the percolator picks candidate rules, the full evaluator confirms
   them, and actions run at most once per (rule, story cluster).
8. **Enrich** (asynchronous): full-text fetch, AI summary or translation, podcast transcript.
9. **Deliver** (asynchronous): webhooks, alerts, digests, output feeds (pull), API (pull),
   UI live refresh (polling the unread counts).

---

## 3. Data model

SQLite schema (`src/db/migrations.ts`). Sources are **shared**: a URL is fetched once no
matter how many users subscribe, as in Inoreader and NewsBlur. Private sources (email,
uploads, saved pages) have an `owner_user_id` and never show up in global monitors.

| Table | Purpose | Temperature |
|---|---|---|
| `users`, `sessions`, `api_tokens` | Identity; scrypt password hashes; hashed tokens | hot |
| `sources` | URL, kind, adapter config, HTTP cache validators, schedule (tier, interval, next fetch), health, WebSub state, change-detection state | hot |
| `subscriptions` | user ↔ source, folder, title override, per-subscription options (full text, dedup, notify) | hot |
| `items` | Normalized metadata: guid, URL, canonical URL, title, author, dates, lang, kind, lead image, enclosures, hashes, SimHash bands, cluster, `duplicate_of`, dedup reason | hot |
| `item_bodies` | Sanitized HTML, plain text, extracted full text | **cold** |
| `items_fts` | FTS5 index (title, author, body, url) with `unicode61 remove_diacritics 2` | index |
| `user_items` | Per-user state: read, starred, hidden, dup, saved, timestamps | hot |
| `tags`, `item_tags` | User tags (from users or rules) | hot |
| `rules`, `rule_fires` | Rules and monitors (query + actions); `UNIQUE(rule_id, cluster_id)` firing ledger | hot |
| `outputs` | Output feed definitions (query, format, excerpt or full, secret token) | hot |
| `webhooks`, `webhook_deliveries` | Endpoints, secrets, delivery attempts | hot |
| `digests` | Scheduled email digests (cron, timezone, query, AI on or off) | hot |
| `ai_credentials`, `ai_usage`, `enrichments` | Encrypted keys, token accounting, cached results | warm |
| `uploads` | Uploaded file metadata; the original is optional and expires | warm |
| `jobs` | Durable queue | hot |
| `audit_log`, `blocklist`, `settings` | Compliance | warm |

---

## 4. Key algorithms

### 4.1 Tiered, adaptive polling

The fetch interval for each source is computed after every fetch from the following
inputs. The design is inspired by Miniflux's *entry frequency* scheduler and NewsBlur's
subscriber-weighted polling.

- **Observed post rate**: the median gap between the last 10 item dates. The poll interval
  is about ¼ of that gap.
- **Subscriber count**: more subscribers shorten the interval (log scale).
- **Publisher hints are minimums**: `<ttl>`, `sy:updatePeriod/Frequency`,
  `Cache-Control: max-age`, `Retry-After`.
- **Tier clamps**: `realtime` (an active WebSub lease, so polling is only a safety net every
  6 h), `hot` (5–15 min), `normal` (15–60 min), `cold` (1–24 h).
- **Errors**: exponential backoff (2^n × base, capped at 24 h). `410 Gone` deactivates the
  source. A permanent redirect rewrites the source URL.
- **Jitter**: ±10% so sources added together do not fire in a burst.

The scheduler claims due sources (`next_fetch_at <= now`) in priority order. It enqueues
`fetch` jobs with the dedupe key `fetch:<sourceId>`, so a source is never fetched twice
concurrently. Workers also limit concurrency per host.

### 4.2 Deduplication: duplicate vs related

```
exact      : (source, guid)       → update in place (edits do not create new unread items)
           : canonical URL         → duplicate        (aggregators, cross-posted feeds)
           : sha256(normalized text) → duplicate      (wire copy under a different URL)
near-dup   : SimHash64 over word 3-shingles of title + first 400 words
             LSH: 4 bands × 16 bits (pigeonhole: Hamming ≤ 3 ⇒ shares ≥ 1 band)
             candidates = items in the last 7 days that share a band
             duplicate if hamming ≤ 3 AND title Jaccard ≥ 0.5 AND length ratio within 0.6–1.67
related    : title Jaccard ≥ 0.6 but the body differs → same cluster, still visible
short text : posts under 25 words use only the exact-hash rule (SimHash is noisy on short text)
```

- A *duplicate* is hidden from a user only if that user already has an item from the same
  cluster. The user still sees the first copy they received.
- A *related* item joins the cluster but stays visible. The UI shows "N related" so the
  same story from different angles is not lost.
- Every decision stores its `dedup_reason` and the item it matched (explainability).
  Users can switch dedup off or make it stricter per subscription.

### 4.3 One query language for search, rules, monitors, outputs and digests

```
climate "carbon tax" -opinion (eu OR europe) title:policy author:smith
feed:12 folder:Tech tag:later is:unread is:starred has:audio has:image
kind:podcast lang:de site:nytimes.com newer:7d after:2026-01-01 /regex/i
```

The parser produces an AST, which has three backends:

1. **SQL compiler**: text terms become an FTS5 `MATCH` expression; field filters become
   `WHERE` clauses. Used for search, outputs and digests.
2. **In-memory evaluator**: runs against a normalized item before or just after storage.
   Used for real-time rules. It tokenizes the same way as FTS5's `unicode61` (case-folded,
   diacritics removed) so search and rules agree.
3. **Percolator**: for each rule it extracts *anchor terms*, a small set of terms at least
   one of which must appear in any matching item:
   AND → the most selective child; OR → the union; NOT, regex or field-only → none
   (the rule is always evaluated). An inverted index maps term → rules. For each item, only
   rules whose anchors intersect the item's tokens, plus the unanchored rules, are fully
   evaluated. The ratio is exported as `rsslistener_percolator_candidate_ratio` (S9). This is
   the same idea as the Elasticsearch percolator and Luwak/Lucene Monitor.

### 4.4 Webpage change detection

This mirrors changedetection.io. The page text is optionally narrowed to a CSS selector,
`ignore` regexes remove noise such as timestamps and counters, and whitespace is collapsed.
The result is hashed and compared with the previous snapshot. A line diff (LCS) becomes an
item with `<ins>`/`<del>` markup. Thresholds (minimum changed characters or percent) stop
trivial churn. With the browser renderer, a screenshot is diffed pixel by pixel for
*visual* changes.

### 4.4.1 Structured page data before a browser

`src/ingest/embedded.ts` reads what pages embed for search engines and their own scripts:
JSON-LD (`ItemList`, articles, `Product` offers, `JobPosting`, `Event`, videos, podcast
episodes, including `@graph` and `mainEntity`) and Next.js/Nuxt page data (the largest
array of objects with a title and a link). It gives:

- **entries** for automatic mode, with reliable dates, authors and images. They replace the
  visible list unless they are much shorter, and otherwise fill in missing fields;
- **facts** (price, availability, salary, place, dates, rating) that change detection adds to
  the page text, so a price change is noticed even when the price is drawn by JavaScript.

For pages set to render in a browser, a plain fetch runs first. If its data is enough (3+
entries, or facts for change mode), the browser is skipped; otherwise the browser is used
and the plain check is skipped for 24 hours. Selector mode and screenshot comparison always
need the browser. `ignoreEmbedded: true` in a page's config turns this off.

### 4.5 AI provider chain

```
task (summary | translate:xx | digest | transcript)
  → cache lookup (enrichments)
  → providers in the user's order, e.g. [server:1 (Ollama), cred:7 (user's Claude key), extractive]
      skip if: budget exceeded · privacy mode forbids remote · provider down
  → result + usage recorded (ai_usage) → cached
```

- `extractive` is a TextRank-style sentence ranker. It always works, costs nothing and
  runs locally.
- The AI layer is provider-agnostic. A provider has one of two API styles, and the server
  owner can configure any number of them (`AI_API`/`AI_URL`/`AI_MODEL`/`AI_KEY`, or
  `AI_1_*` … `AI_9_*` for several, ids `server:0` … `server:9`). Users add their own
  (`cred:N`) and choose the order.
- `openai` style covers most vendors and every local server (Ollama, llama.cpp, vLLM,
  LM Studio, OpenRouter, Mistral, Groq…) through the chat-completions or
  audio-transcriptions API.
- `anthropic` style is the example of a vendor SDK integration: it uses the official
  `@anthropic-ai/sdk` (default model `claude-opus-5-5`) with explicit `effort`, refusal
  handling and server-side fallbacks. Adding another vendor SDK means one class that
  implements `AiProvider`.
- Article text is untrusted. It goes inside delimiters, and the system prompt tells the
  model to treat it as data. The output is rendered as escaped text.
- Keys the user supplies are encrypted with AES-256-GCM (key from `SECRET_KEY` via scrypt).

### 4.6 Media proxy

`/media/<hmac>/<b64url(url)>`. The HMAC-SHA256 signature stops the proxy from being used
as an open proxy. Every connection checks the resolved IP against private ranges (SSRF
and DNS-rebinding safe). Only `image/*`, `audio/*` and `video/*` content is allowed. SVG
is served with a sandbox CSP. Cookies and Referer are stripped. Images are cached on disk
with a TTL and an LRU size cap. Audio and video use streaming range passthrough. Plain
`http` media is fetched server-side and served over the app's origin, which enforces
encryption to the browser.

### 4.7 Web app and PWA

The UI is one React app that works as a website and as an installed app on phones and
desktops.

| Capability | How |
|---|---|
| Installable | Web app manifest (standalone, maskable icons, shortcuts, window-controls overlay on desktop), app badge with the unread count |
| Offline reading | Service worker: app shell and hashed assets cache-first; read-only API responses network-first with cache fallback; recent unread articles prefetched in idle time (skipped with Data Saver) |
| Offline actions | Read, star and tag changes go to an outbox in `localStorage` and replay on reconnect; they are idempotent, so a replay is safe |
| Share to RSSListener | Web Share Target (POST, multipart): shared links go to Read later, shared files (PDF, EML, Markdown, OPML…) to uploads; the service worker holds files until the app uploads them; a server fallback handles the first share before the worker is active |
| Notifications | Web Push with VAPID (RFC 8292) and `aes128gcm` payload encryption (RFC 8291) using only `node:crypto`; a "Push notification" action on rules and monitors; 30 per hour per user; dead subscriptions (404/410) removed |
| `web+feed:` links | Protocol handler opens the subscribe dialog |

Privacy: everything cached for a user is deleted on sign-out; push payloads are encrypted
end to end between the server and the browser; the service worker never caches
mutations or third-party responses.

**Plain language.** UI text is written for people who read English as a second language:
short sentences and everyday words ("alerts" instead of monitors, "Send to apps" instead
of webhooks, "Email summaries" instead of digests). Explanations live in accessible (i)
info tips (hover, keyboard focus or tap; Escape closes) instead of paragraphs. A Help & FAQ
page (`?`) and `docs/FAQ.md` come from one source, `web/src/faq.ts`.

### 4.8 Export

Exports use formats people can open without special tools, and never delete anything:

| What | Formats |
|---|---|
| Any list, search, folder, tag or alert | Web page (prints well; a `view=1` variant opens in the browser for Save as PDF), Markdown, CSV spreadsheet, JSON; whole articles, short text or titles only |
| One article | PDF (print view), Markdown with front matter for notes apps, web page, copy as Markdown |
| Subscriptions | OPML (all or one folder) for other readers, CSV |
| Rules and alerts | JSON that imports again (skips duplicates; webhook targets become "all connected apps") |
| Everything | One ZIP with a plain-English README, kept articles in three formats, subscriptions, rules, account data and kept original uploads |

CSV cells are protected against spreadsheet formula injection; the export page carries
its own strict CSP; the ZIP writer is a small dependency-free implementation in
`src/delivery/export.ts`.

---

## 5. Engineering challenges and mitigations

| Challenge | Mitigations built in |
|---|---|
| **Source fragility** (bad markup, changing layouts, anti-bot, JavaScript-heavy pages) | Lenient parser chain (XML → forgiving XML → HTML discovery → automatic scrape); encoding sniffing; date fallback parsers; per-source health with error streaks, backoff and "needs attention" status; selector failure falls back to automatic list extraction; challenge-page detection escalates to the browser renderer when allowed; permanent redirects followed and saved; `robots.txt` respected for scraping; honest User-Agent; bridges (RSSHub, RSS-Bridge) for closed platforms. |
| **Standing-query cost** | Percolator anchors (most rules never run for a given item); rule compilation cached; FTS5 index updated in the same transaction (no reindex lag); monitors over global public content use the same index; the candidate ratio metric guides tuning. Scale-out: move the index to Tantivy, Meilisearch or OpenSearch behind `SearchIndex`. |
| **Dedup tuning** | Separate *duplicate* (hide) from *related* (group); stricter rules for short text; title and length guards; per-user and per-subscription override; every decision stored with its reason; test corpus with syndicated, rewritten and distinct same-headline cases. |
| **Compliance and reliability** | Retention tiers (cold bodies purged before metadata; starred and tagged kept); orphaned sources reaped; GDPR export and delete; audit log; domain blocklist for takedowns; output feeds default to excerpts; encrypted secrets; media proxy; durable queue with leases, retries, dead letter and idempotency keys; per-stage latency histograms; health and readiness probes. |

---

## Prior art and what we take from it

| Project | Lesson applied |
|---|---|
| **Miniflux** (Go) | Sanitizer allowlist; tracking-parameter removal; entry-frequency scheduler; media proxy with HMAC; Google Reader and Fever API compatibility; a single binary with Postgres. |
| **FreshRSS** (PHP) | Google Reader API details; XPath and CSS "HTML + XPath" web scraping feeds; a rich filter and search syntax (`intitle:`, `author:`, `#tag`). |
| **NewsBlur** | Shared feed fetching across users; subscriber-weighted fetch priority; story hashing for dedup; "intelligence" training (our rules). |
| **Tiny Tiny RSS** | Filter rules with actions; label system; plugin-style source hooks. |
| **CommaFeed** | Feed fetch deduplication across users; minimal reader UI. |
| **RSSHub / RSS-Bridge** | Route-based adapters for platforms without feeds; we resolve to these as bridges when configured. |
| **changedetection.io** | Text and visual change detection, CSS filters, ignore patterns, diff rendering. |
| **Kill the Newsletter** | Per-user inbound email address turned into a feed; one feed per sender. |
| **Mozilla Readability** | Full article extraction (used directly). |
| **Huginn / n8n** | Event → condition → action automation; webhooks as first-class output. |
| **WebSub (W3C)** | Push subscriptions with signed delivery and lease renewal. |
| **Standard Webhooks** | `webhook-id`, `webhook-timestamp`, `webhook-signature` (HMAC-SHA256) scheme. |
| **Elasticsearch percolator, Lucene Monitor** | Reverse search for standing queries using anchor-term pre-filtering. |
| **PDF24** | Many document tools behind one simple UI, with **local processing**, **files deleted automatically after processing**, and no account needed for basic use. We apply this to uploads: extraction runs locally (pdf.js), originals are deleted by default after extraction, and every conversion (PDF, HTML, Markdown, EML → article) sits behind one "Upload" action. |

---

## 6. Gaps in the brief and how they were resolved

| Gap or ambiguity | Decision |
|---|---|
| No stack or hosting specified | TypeScript on Node 22, SQLite with FTS5, no required external services; Docker image; scale-out path documented (§9). |
| Accounts and multi-tenancy not mentioned | Multi-user from day one: sessions, API tokens, admin role, per-user private sources. |
| "Social channels" without APIs | Use official or public endpoints (YouTube feeds, Reddit RSS, Mastodon RSS, Bluesky public AppView, GitHub Atom, Telegram public preview). Closed networks only through a bridge the user configures (`RSSHUB_URL`, `RSS_BRIDGE_URL`). |
| No client compatibility mentioned | Google Reader API (de facto standard: Inoreader, FreshRSS, Miniflux) so existing mobile and desktop apps work. |
| Read-it-later and saved pages | "Save URL" creates a private item using Readability. Starred and saved streams are kept regardless of retention. |
| OPML | Import and export, per folder too. |
| Export (beyond OPML) | Articles as web page/PDF, Markdown, CSV or JSON; rules export and import; one ZIP with everything. |
| AI vendor lock-in | Provider-agnostic: any OpenAI-compatible API or the Anthropic API, configured by the server owner or per user; a built-in summary needs no AI. |
| Non-native English readers | Plain-language UI, info tips instead of paragraphs, a searchable FAQ. |
| JavaScript-heavy sites | Optional headless-browser rendering, off by default and chosen per page, because it costs much more memory and time and adds little for normal feeds. Before the browser, RSSListener reads data pages embed (JSON-LD, Next.js/Nuxt page data) and skips the browser when that is enough. |
| Keyboard-driven reading | j/k/o/m/s/v/r/`/` shortcuts in the web UI (Google Reader conventions). |
| Notifications | Email alert and webhook actions on rules; unread polling in the UI. |
| Copyright boundaries | Output feeds default to excerpts; full text only for the subscriber's private view; domain blocklist and takedown tooling; `robots.txt` honored for scraping and full-text fetches. |
| Data retention | Configurable global and per-source limits; bodies (cold) expire before metadata; starred and tagged items kept. |
| Abuse (open proxy, SSRF, email spam) | Signed proxy URLs; IP-range checks on every outbound connection; SMTP accepts only known recipient tokens; rate limits on auth and API. |
| Observability | Prometheus `/metrics`, `/healthz`, `/readyz`; structured logs; per-stage latency. |
| Language and translation | Language detection at ingestion; per-user target language; translation as an AI task. |
| Accessibility | Semantic HTML, keyboard navigation, `prefers-color-scheme` dark mode, reduced motion. |

---

## 7. Roadmap and status

Legend: ✅ done in this repository · 🟡 partial or basic · ⏭ planned

### Phase 0: Foundations
- ✅ Project scaffold, config, logging, metrics, SQLite migrations, durable job queue
- ✅ Auth (sessions, API tokens, scrypt), admin CLI

### Phase 1: Core reader
- ✅ Fetcher (conditional GET, charset, SSRF guard, size and time caps, redirects, per-host limits)
- ✅ Parsers (RSS 0.9x/1.0/2.0, Atom, JSON Feed; media, itunes, podcast and yt namespaces)
- ✅ Discovery and resolvers (autodiscovery, YouTube, Reddit, Mastodon, Bluesky, GitHub, Apple Podcasts, Telegram, bridges)
- ✅ Normalizer and sanitizer (tracker stripping, URL canonicalization, lazy images, embeds allowlist)
- ✅ Tiered adaptive scheduler
- ✅ Hot/cold storage and FTS5 search
- ✅ REST API and web UI (three-pane, keyboard shortcuts, dark mode)
- ✅ Progressive web app: installable, offline reading and offline actions, share target, Web Push alerts
- ✅ OPML import and export

### Phase 2: Noise control and automation
- ✅ Exact and near-duplicate detection with duplicate/related clustering
- ✅ Query language (search, rules, monitors, outputs, digests)
- ✅ Percolator for standing queries
- ✅ Rule actions (tag, star, read, hide, webhook, email alert, push notification, full text, summarize, translate)

### Phase 3: Universal input
- ✅ Web pages without feeds (selectors, automatic, text change detection)
- 🟡 Headless browser rendering and visual diff (Playwright optional at runtime)
- ✅ Email newsletters (SMTP + HTTP inbound, one source per sender)
- ✅ Uploads (PDF, HTML, Markdown, text, EML) with delete-after-processing
- ✅ WebSub subscriber and generic push webhooks
- ✅ Podcasts (enclosures, `podcast:transcript`), YouTube video items

### Phase 4: AI and privacy
- ✅ Provider-agnostic chain (built-in, any OpenAI-compatible API, Anthropic API as the SDK example), encrypted keys, budgets, cache
- ✅ Summaries, translations, multi-article digests
- 🟡 Transcription (`podcast:transcript` ingest + Whisper-compatible API; no bundled model)
- ✅ Media privacy proxy

### Phase 5: Delivery and compliance
- ✅ Output feeds (RSS, Atom, JSON Feed)
- ✅ Signed webhooks with retries
- ✅ Scheduled email digests (SMTP or file outbox)
- ✅ Google Reader–compatible API
- ✅ Retention, export, account deletion, blocklist, audit log
- ✅ User-friendly exports: articles (web page/PDF, Markdown, CSV, JSON), subscriptions per folder, rules with import, everything as a ZIP
- ✅ Plain-language UI with (i) info tips, Help & FAQ page and `docs/FAQ.md`
- ✅ Structured page data (JSON-LD, Next.js/Nuxt page data) read before a headless browser

### Phase 6: Hardening and scale (next)
- ⏭ Postgres adapter behind the repository layer; object storage for blobs
- ⏭ External search engine adapter for large instances
- ⏭ Fever API and a browser extension (one-click subscribe and save)
- ⏭ Background Sync and periodic background refresh where browsers support them
- ⏭ EPUB and DOCX upload converters; OCR for scanned PDFs
- ⏭ Learned dedup thresholds from user "not a duplicate" feedback
- ⏭ Per-tenant quotas and billing hooks
- ⏭ Translations of the UI and FAQ into other languages

---

## 8. Testing strategy

- **Unit**: parsers (fixture corpus, including malformed feeds), sanitizer (XSS vectors,
  trackers), URL canonicalization, SimHash and dedup classification, query parser,
  evaluator and SQL equivalence, percolator anchors, scheduler intervals, change-detection
  diffing, automatic list extraction, MIME parsing, proxy signing and IP-range checks,
  webhook signatures, extractive summarizer, AI provider routing (mocked HTTP).
- **Integration**: a local HTTP fixture server checks conditional GET (304), redirects,
  WebSub verification and delivery, and the end-to-end pipeline (fetch → items → rules →
  webhook); API tests through `fastify.inject` (auth, subscriptions, search, Google Reader API).
- **Crypto vectors**: Web Push encryption is checked against the RFC 8291 test vector;
  VAPID tokens are verified with the public key.
- **End to end**: `npm run test:e2e` drives the built app in Chromium (Playwright): register,
  discover and subscribe, keyboard reading, search, save as alert, export a list as
  Markdown, an article as a printable page, the ZIP download, info tips, Help & FAQ search,
  service worker and manifest, offline reading, offline changes syncing on reconnect, phone
  layout and back navigation, and the share target.
- **Docs in sync**: a test checks that `docs/FAQ.md` matches the in-app FAQ and that FAQ
  sentences stay short.

Run `npm test` (unit and integration) and `npm run build:web && npm run test:e2e`.

---

## 9. Scale-out path

1. Split roles across processes (`api` × N behind a load balancer, `worker` × M,
   one `scheduler`).
2. Move from SQLite to Postgres (`SKIP LOCKED` queue; partition `items` and `user_items`
   by time) and put blobs and media in S3-compatible storage.
3. Move search and percolation to a dedicated engine; keep the AST and anchors as the
   contract.
4. Fan-out on write becomes a hybrid: precompute for small feeds, read-time merge for very
   large audiences (Twitter-style).
5. Shard fetchers by host hash for politeness and connection reuse.
