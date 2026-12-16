# Goal

## Mission

Build **RSSListener**: a unified content aggregation, normalization and automation platform that
looks like a feed reader. RSSListener pulls information from any digital source, turns every
input into one standard article format, removes noise and duplicates, runs the user's
automations, and delivers clean streams wherever the user wants them.

Inoreader is the main product reference. The engineering approach borrows from open-source
readers and tools (see [PLAN.md § Prior art](PLAN.md#prior-art-and-what-we-take-from-it)).

## Who it is for

| Persona | Needs |
|---|---|
| **RSSListener** | One calm inbox for blogs, news, newsletters, podcasts, videos and social posts, with accurate unread counts and no repeated stories. |
| **Researcher / analyst** | Standing keyword monitors across every source, page-change alerts, fast full-text search, exports. |
| **Automator** | Rules that tag, route, notify or call webhooks, plus normalized output feeds and an API for other tools. |
| **Privacy-conscious user** | No trackers, a proxy for external media, local AI by default, self-hosting, and full data export and deletion. |

## Product goals

1. **Universal input.** Accept RSS 0.9x/1.0/2.0, Atom and JSON Feed; web pages that have
   no feed (selector or automatic extraction, text or visual change detection, optional
   headless browser); inbound email newsletters (SMTP and HTTP); social channels
   (YouTube, Reddit, Mastodon, Bluesky, GitHub, Telegram, and bridges to RSSHub or
   RSS-Bridge); podcasts and video; uploaded files (PDF, HTML, Markdown, text, EML, OPML);
   and generic push webhooks.
2. **One schema.** Every input becomes the same `Item` shape: sanitized HTML, plain text,
   canonical URL, authors, dates, language, media and enclosures, lead image and
   provenance. Tracking pixels, tracking parameters, scripts and broken markup are removed
   at ingestion.
3. **No noise.** Exact and near-duplicate detection runs on the server **before** items
   reach users. Duplicates are hidden. Related coverage from different outlets is grouped,
   not hidden, so distinct perspectives stay visible. Unread counts stay accurate, and a rule
   fires once per story.
4. **Automation.** Users define rules and keyword monitors in one query language. Every
   incoming item is checked against them in real time. Actions include tag, star, mark
   read, hide, webhook, email alert, fetch full text and AI summary.
5. **Instant search.** Full-text search is available about one second after ingestion.
   Hot metadata, cold bodies and the search index are stored separately.
6. **AI that respects the user.** Summaries, translations, transcripts and multi-article
   digests use a chain of providers the user chooses: built-in extractive (always available
   and free), any AI provider the server owner configures (local models such as Ollama,
   llama.cpp, vLLM or Whisper servers, any OpenAI-compatible service, or Claude through the
   Anthropic API), or keys the user supplies. No single vendor is required. Results are
   cached and budgets are enforced.
7. **Privacy by default.** External media goes through a signed, SSRF-safe caching proxy.
   The app loads no third-party scripts. Secrets are encrypted at rest. Uploaded originals
   are deleted after processing unless the user keeps them. Users can export all their
   data, and deleting an account removes everything.
8. **Deliver anywhere.** Delivery channels are the web app (installable as a PWA on
   phones and desktops, with offline reading, a system share target and push
   notifications), a REST API, a Google Reader–compatible API (so Reeder, NetNewsWire,
   FeedMe and similar clients work), RSS/Atom/JSON output feeds, signed webhooks,
   scheduled email digests and OPML.

## Success criteria (measurable)

| # | Criterion | Target |
|---|---|---|
| S1 | Valid and common-malformed feeds parse correctly (test corpus) | 100% of fixtures |
| S2 | Polling uses conditional GET; an unchanged feed costs one `304` | Verified in integration test |
| S3 | Push sources (WebSub, webhook, email) take an item from receipt to searchable and rules-evaluated | p95 < 2 s on one node |
| S4 | Syndicated copies (same text, different URL or outlet) are collapsed | ≥ 95% on the test corpus |
| S5 | Distinct articles that share a headline are **not** hidden | 0 false hides on the test corpus |
| S6 | Each rule fires at most once per story cluster | Enforced by a unique constraint |
| S7 | Output HTML has no script, event handler, `javascript:` URL or known tracker pixel | Enforced by the sanitizer test suite |
| S8 | Every external media URL in rendered content is rewritten to the signed proxy (when enabled) | Sanitizer test |
| S9 | Standing queries scale: the share of rules fully evaluated per item is far below the total | Percolator candidate-ratio metric exposed |
| S10 | One command starts the whole platform with no external services | `npm start` or `docker compose up` |
| S11 | The web app installs as a PWA, reads offline, syncs offline changes and accepts shared links | `npm run test:e2e` |

## Non-goals (for now)

- Getting around paywalls, CAPTCHAs or explicit bot blocks. RSSListener identifies itself,
  respects `robots.txt` when scraping, and backs off.
- Scraping closed social networks without a sanctioned API or a bridge the user runs.
- Republishing other people's full content publicly. Output feeds default to excerpts.
- Multi-region active-active deployment. A single node with a durable queue is the first
  target; the plan describes the path to scale out.
- Native mobile apps. Mobile is served by the installable web app (PWA) and by
  third-party Google Reader API clients.

## Constraints & principles

- **Runs anywhere:** Node ≥ 22 and SQLite (WAL + FTS5), with no required external
  services. Postgres, object storage, a separate search engine and Redis are scale-out
  options behind interfaces, not requirements.
- **Untrusted input everywhere:** feeds, pages, emails, files and AI output are all
  treated as hostile. Everything is sanitized, size-capped, time-limited and checked
  against SSRF.
- **Idempotent pipeline:** every stage can be retried, and duplicate deliveries are
  harmless.
- **Explainability:** a user can always see why an item was hidden, tagged or grouped
  (the dedup reason and the rule that matched).
- **Graceful degradation:** with no AI provider, RSSListener uses extractive summaries; with no
  browser, plain HTTP; with no SMTP, a file outbox; without a public URL, polling only.
