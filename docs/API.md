# API reference

Base URL: your `PUBLIC_URL`. JSON in and out unless noted.

**Authentication** (any one):

- `Authorization: Bearer rdr_…` with a token from Settings → Apps & API or `POST /api/tokens`.
- The `rsslistener_session` cookie from `POST /api/auth/login`. Requests that change data must also
  send `X-Requested-With: rsslistener` (CSRF protection).
- `Authorization: GoogleLogin auth=…` for the Google Reader API only.

Errors return `{"error": "message"}` with a 4xx/5xx status. Invalid input returns 400 with
`details`; unreachable or unparsable sources return 422.

## Account

| Method | Path | Body / query | Notes |
|---|---|---|---|
| POST | `/api/auth/register` | `{email, password}` | First user becomes admin; later sign-ups need `REGISTRATION=open` |
| POST | `/api/auth/login` | `{email, password}` | Sets the session cookie |
| POST | `/api/auth/logout` | | |
| GET | `/api/auth/status` | | `{authenticated, registration}` |
| GET | `/api/me` | | Profile, settings, newsletter address, AI usage, server features |
| PATCH | `/api/me/settings` | `{theme?, dedup?, mediaProxy?, markReadOnScroll?, targetLang?, aiChain?, aiLocalOnly?, timezone?}` | |
| POST | `/api/me/password` | `{current, password}` | |
| GET | `/api/me/export` | | Everything about you as JSON (GDPR Art. 20) |
| DELETE | `/api/me` | `{password}` | Deletes the account and its data |
| GET/POST/DELETE | `/api/tokens`, `/api/tokens/:id` | `{name}` | The token is shown once on creation |

## Sources and subscriptions

| Method | Path | Body / query | Notes |
|---|---|---|---|
| POST | `/api/discover` | `{url}` | Returns `options[]` (`kind`, `url`, `title`, `config`, `note`) to pass to subscribe |
| GET | `/api/subscriptions` | | With unread counts and health (`status`, `tier`, `intervalS`, `lastSuccessAt`, `errorCount`, `lastError`) |
| POST | `/api/subscriptions` | `{kind, url, title?, config?, folder?, options?: {fullText?, dedup?}}` | `kind`: `feed`, `webpage`, `bluesky` |
| PATCH | `/api/subscriptions/:id` | `{title?, folder?, options?, config?}` | |
| DELETE | `/api/subscriptions/:id` | | Starred and tagged articles are kept |
| POST | `/api/subscriptions/:id/refresh` | | Queue a fetch now |
| POST | `/api/subscriptions/push` | `{title, folder?}` | Creates a private source; returns `pushUrl` |
| GET | `/api/folders` · POST `/api/folders/rename` | `{from, to}` | |
| GET | `/api/opml/export` · POST `/api/opml/import` | OPML file (multipart) or `{opml}` | |
| POST | `/api/uploads?keep=1` | multipart `file` (repeatable) | PDF, EML, Markdown, HTML, text, feed or OPML. Originals are deleted after processing unless `keep=1` |
| POST | `/api/save` | `{url}` | Read later: extracts the article and stars it |

### Export and import

All export routes are `GET` and download a file (`Content-Disposition: attachment`).

| Method | Path | Query or body | Notes |
|---|---|---|---|
| GET | `/api/export/items` | `stream?, q?, format=html\|md\|csv\|json, content=full\|summary\|titles, limit≤5000, unread=1?, title?, view=1?` | Articles from any stream or search. `html` opens in any browser and prints well; `view=1` shows it in the browser instead of downloading (for Save as PDF). CSV cells are protected against spreadsheet formulas |
| GET | `/api/export/items/:id` | `format=md\|html\|json, view=1?` | One article. Markdown starts with front matter (title, source_url, author, published, tags) for notes apps |
| GET | `/api/export/subscriptions` | `format=opml\|csv, folder?` | All subscriptions or one folder |
| GET | `/api/export/rules` · POST `/api/import/rules` | rules file (JSON body or multipart) | Import skips rules you already have and returns `{imported, skipped}` |
| GET | `/api/export/all` | | One ZIP: README.txt, kept articles (html, md, csv), subscriptions (opml, csv), rules.json, account.json and kept original uploads |

Web page `config`: `{mode: "auto"}`; `{mode: "selectors", selectors: {item, title?, link?, date?, content?, image?, author?}}`
(values are CSS selectors, `selector@attr` reads an attribute); `{mode: "change", changeSelector?, ignore?: [regex], minChange?, visual?}`;
plus `render: "browser"` for JavaScript-heavy pages (needs `BROWSER_RENDERING=true`). Structured data in the
page (JSON-LD, Next.js/Nuxt page data) is read first, and the browser is skipped when it is enough; set
`ignoreEmbedded: true` to always use the visible page.

## Articles

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/items` | `stream?`, `q?`, `unread=1`, `limit≤500`, `cursor`, `order=newest|oldest`, `hidden=1` | Streams: `all`, `unread`, `starred`, `feed:<sourceId>`, `folder:<name>`, `tag:<name>`, `rule:<id>`, `kind:<kind>`. Returns `{items, cursor?}` |
| GET | `/api/items/:id` | | Sanitized `html`, `fullHtml`, `enclosures`, `relatedItems`, `enrichments`, `matchedRules` |
| POST | `/api/items/state` | `{ids, read?, starred?, hidden?}` | Returns `{changed}` |
| POST | `/api/items/mark-all-read` | `{stream?, q?, olderThan?}` | `olderThan` (ms) protects articles that arrived while you were reading |
| POST | `/api/items/:id/tags` | `{tag, add?}` | |
| POST | `/api/items/:id/fulltext` | | Fetches and extracts the full article |
| POST | `/api/items/:id/ai` | `{task, force?}` | `summary`, `translate:<lang>`, `transcript` |
| POST | `/api/streams/briefing` | `{stream?, q?, limit?}` | AI overview of unread articles |
| GET | `/api/counts` | | Unread per source, tag and rule; starred total |
| GET/DELETE | `/api/tags`, `/api/tags/:name` | | |

The query language is described in the README.

## Rules and monitors

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/rules` | | |
| POST | `/api/rules/preview` | `{query, days?}` | `{count, sample}` over recent articles |
| POST | `/api/rules` | `{name, kind: "filter"|"monitor", query, scope?: "subscriptions"|"public", actions, enabled?, applyToExisting?}` | |
| PATCH | `/api/rules/:id` | any of the above | Unspecified fields are kept |
| POST | `/api/rules/:id/apply` | | Apply to existing articles |
| DELETE | `/api/rules/:id` | | |

Actions: `{type:"tag", tag}`, `star`, `read`, `hide`, `{type:"webhook", webhookId?}`, `email`,
`push`, `fulltext`, `summarize`, `{type:"translate", lang}`. State actions (tag, star, read,
hide) apply to every matching copy; the others fire once per story cluster and never for a
source's initial backlog.

## Delivery

| Method | Path | Body | Notes |
|---|---|---|---|
| GET/POST/DELETE | `/api/outputs`, `/api/outputs/:id` | `{name, stream?, query?, mode?: "excerpt"|"full", limit?}` | Public URLs: `/out/<token>.rss`, `.atom`, `.json` |
| GET/POST/PATCH/DELETE | `/api/webhooks`, `/api/webhooks/:id` | `{name, url, events?}` | Secret shown once. Events: `rule.matched`, `item.new`, `digest.ready` |
| POST | `/api/webhooks/:id/test` · GET `/api/webhooks/:id/deliveries` | | |
| GET/POST/DELETE | `/api/digests`, `/api/digests/:id` | `{name, cron, timezone?, stream?, query?, email?, ai?, maxItems?}` | POST `/api/digests/:id/send` sends now |
| GET | `/api/ai/providers` | | `{chain, available}`: the AIs tried in order (the built-in `extractive` is always last) and all AIs the user can pick. Ids: `server:N` (set up by the server owner), `cred:N` (the user's own key) |
| GET/POST/DELETE | `/api/ai/credentials`, `/api/ai/credentials/:id` | `{provider: "openai-compatible"\|"anthropic"\|"whisper", name?, baseUrl?, model?, apiKey?}` | The user's own AI keys. Keys are encrypted and never returned |
| PATCH | `/api/me/settings` | `{aiChain?: string[], aiLocalOnly?: boolean}` | Choose the AI order, or only AI on the user's own network |
| GET | `/api/push/config` | | VAPID public key for `PushManager.subscribe` |
| POST/DELETE | `/api/push/subscriptions` | `PushSubscription.toJSON()` / `{endpoint}` | |
| POST | `/api/push/test` | | |

### Webhook payloads

```json
{
  "type": "rule.matched",
  "timestamp": "2026-01-01T12:00:00.000Z",
  "data": {
    "rule": { "id": 3, "name": "Outages", "kind": "monitor" },
    "item": {
      "id": 42, "title": "…", "url": "https://…", "author": "…", "summary": "…",
      "kind": "article", "lang": "en", "imageUrl": null,
      "publishedAt": "…", "storyId": 40,
      "source": { "id": 7, "title": "…", "url": "…" },
      "appUrl": "https://rsslistener.example/?item=42"
    }
  }
}
```

Requests follow [Standard Webhooks](https://www.standardwebhooks.com/): headers
`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>` over
`<id>.<timestamp>.<body>`, keyed with the base64 part of your `whsec_…` secret. Reject
timestamps more than five minutes old. Failed deliveries are retried with exponential
backoff (8 attempts); a webhook is disabled after 50 consecutive failures.

```js
import crypto from "node:crypto";
function verify(secret, headers, body) {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = crypto.createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
  return headers["webhook-signature"].split(" ").some((s) => s === `v1,${expected}`);
}
```

## Inbound

| Method | Path | Notes |
|---|---|---|
| POST | `/push/:token` | RSS/Atom XML, JSON Feed, or JSON `{title, url?, body?, html?, author?, published?, image?, tags?}` (single object, array, or `{items: [...]}`). Returns 202 `{accepted, updated, duplicates}` |
| GET/POST | `/websub/callback/:id/:token` | WebSub verification and signed content delivery |
| POST | `/api/inbound/email` | Raw RFC 822 message (`message/rfc822`) or `{raw, encoding?, recipient}`; headers `X-Inbound-Secret` and `X-Recipient` |
| POST | `/share` | Web Share Target fallback (`title`, `text`, `url`) |
| SMTP | port `SMTP_INBOUND_PORT` | Mail to `<token>@INBOUND_DOMAIN` (plus-addressing sorts into folders) |

## Google Reader API

Mounted at `/accounts/ClientLogin` and `/reader/api/0/…`: `token`, `user-info`,
`subscription/list|quickadd|edit`, `tag/list`, `unread-count`, `stream/items/ids`,
`stream/items/contents`, `stream/contents/<stream>`, `edit-tag`, `mark-all-as-read`,
`rename-tag`, `disable-tag`. The test suite covers the login, listing, stream and
edit flows that these clients use; individual apps have not been tested against it yet.

## Operations

| Path | Notes |
|---|---|
| `/healthz` | Liveness |
| `/readyz` | Database reachable |
| `/metrics` | Prometheus metrics (`Authorization: Bearer $METRICS_TOKEN` if set) |
| `/api/admin/stats`, `/api/admin/sources?status=error`, `/api/admin/jobs/:id/retry`, `/api/admin/blocklist`, `/api/admin/retention` | Admin only |
