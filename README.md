# RSSListener

RSSListener collects content from many kinds of sources, cleans it up, removes duplicates, and
lets you search it and act on it automatically. It is presented as a feed reader you can
use on the web, install on your phone or desktop, or connect to your favourite reader app.

- **Follow almost anything**: RSS, Atom and JSON feeds; websites without feeds (by article
  list, CSS selectors, or change detection); YouTube, Reddit, Mastodon, Bluesky, GitHub,
  Telegram and podcasts; email newsletters; uploaded PDFs, emails, Markdown and HTML;
  anything that can POST to a webhook.
- **Clean and deduplicated**: tracking parameters, pixels and broken markup are removed.
  When the same story arrives from several sources you see it once, with the other
  versions linked as "Also covered by".
- **Search and automation**: one query language for search, rules, monitors, output feeds
  and digests. Rules run as articles arrive and can tag, star, hide, notify, call webhooks,
  fetch the full text, summarize or translate.
- **AI, your way**: summaries, translations, transcripts and digest overviews with any AI
  provider: one running on your own computer (Ollama, LM Studio…), any OpenAI-compatible
  service, or Claude through the Anthropic API. Users can add their own keys. A built-in
  summary method works with no AI at all.
- **Private by default**: images and media load through a signed proxy, so publishers and
  trackers don't see your IP address.
- **Deliver anywhere**: installable web app with offline reading and push notifications,
  REST API, Google Reader API (Reeder, NetNewsWire, FeedMe…), RSS/Atom/JSON output feeds,
  signed webhooks, email digests, OPML.

See [GOAL.md](GOAL.md) for the product goals and success criteria and [PLAN.md](PLAN.md) for
architecture, algorithms, prior art and the roadmap.

## Quick start

Requires Node.js 22.13 or newer. No database server is needed: RSSListener uses SQLite.

```bash
npm install
npm run build
npm start            # http://localhost:8080
```

The first account you create becomes the administrator.

With Docker:

```bash
docker compose up -d                       # RSSListener only
docker compose --profile ai up -d          # plus a local model server (Ollama)
docker compose --profile bridges up -d     # plus RSSHub and RSS-Bridge for closed platforms
```

For development, run `npm run dev` (API with reload) and `npm run dev:web` (UI on
http://localhost:5173, proxied to the API).

### Run it on a server

RSSListener has to run all the time: it checks feeds on a schedule, runs background jobs and
receives newsletters. Use a server that runs continuously and keeps its disk. Hosts that only
run code per request, such as Vercel, don't work for this.

[deploy/oracle/README.md](deploy/oracle/README.md) sets it up for free on Oracle Cloud,
with HTTPS, daily backups and one-command updates. The same scripts work on any Ubuntu server.

## Configuration

Everything is optional and set through environment variables. [.env.example](.env.example)
lists them all with explanations. The ones you'll most likely set:

| Variable | Purpose |
|---|---|
| `PUBLIC_URL` | The address people use to reach RSSListener. Needed for real-time WebSub updates, push notifications, output feed links and email. |
| `REGISTRATION` | `open` (default) or `closed` after you've created your accounts. |
| `INBOUND_DOMAIN`, `SMTP_INBOUND_PORT` | Receive newsletters by email. Point the domain's MX record at this server. |
| `SMTP_URL`, `MAIL_FROM` | Send digests and alerts. Defaults to writing `.eml` files to `data/outbox`. |
| `AI_API`, `AI_URL`, `AI_MODEL`, `AI_KEY` | An AI for summaries, translations and digests. `AI_API=openai` works with most providers and with local apps (Ollama, LM Studio, vLLM). `AI_API=anthropic` uses Claude. Add more with `AI_1_*`, `AI_2_*`… (tried in order). Users can also add their own keys. |
| `AI_TRANSCRIBE_URL` | A speech-to-text service (any Whisper-compatible one) for podcast and video transcripts. |
| `RSSHUB_URL`, `RSS_BRIDGE_URL` | Bridges for platforms that don't publish feeds. |
| `ALLOW_PRIVATE_NETWORKS` | Keep `false` on shared servers: it stops users from making the server fetch internal addresses. |

Data lives in `RSSLISTENER_DATA_DIR` (default `./data`): the SQLite database, the generated
secret key, VAPID keys for push notifications, the media cache and the email outbox. Back up
this directory.

## Using RSSListener

**Add content** with **+ Add**. Paste a website, feed or profile address and RSSListener finds
the feed, or offers to follow the page itself. The same dialog saves pages for later,
uploads files, shows your private newsletter address, creates an address other apps can
send items to, and imports your subscriptions from another reader (OPML).

**Install the app.** In Chrome, Edge or Safari, use "Install app" or "Add to Home Screen".
The installed app works offline, shows your unread count on its icon, appears in the share
menu (share a link to save it, or a PDF to add it), and can show notifications.

**Search** with the box at the top:

| Syntax | Meaning |
|---|---|
| `climate policy` | both words |
| `"carbon tax"` | exact phrase |
| `climate -sports`, `NOT` | exclude |
| `solar OR wind`, `( … )` | either; grouping |
| `title:`, `author:`, `url:`, `body:` | search one field |
| `feed:`, `folder:`, `site:`, `#tag` | limit to sources, folders, sites, tags |
| `is:unread`, `is:starred`, `has:image`, `has:audio`, `kind:video`, `lang:de` | filters |
| `newer:7d`, `older:1y`, `after:2024-01-01`, `before:…` | dates |
| `/regex/i`, `pre*` | regular expressions and prefixes |

Any search can be saved as an **alert** (its own list of matches, optionally across all
public sources on the server) or turned into a **rule** that acts on new articles.
Notifications and messages to other apps are sent once per story, even when many sites
publish it.

**Export** with the ⤓ buttons: a list or search as a web page (printable, so you can save
it as a PDF), Markdown, a spreadsheet or JSON; one article as PDF or Markdown;
subscriptions as OPML or CSV; rules to a file you can import again. Settings → Your data
downloads everything as one ZIP file.

**Keyboard**: `j`/`k` next and previous, `o` open, `m` read/unread, `s` star, `v` open
original, `f` full text, `i` summarize, `/` search, `a` add, `Shift+A` mark all read,
`?` Help & FAQ.

**Help**: the app has a Help & FAQ page (`?`). The same questions and answers are in
[docs/FAQ.md](docs/FAQ.md).

**Other reader apps**: in Reeder, NetNewsWire, ReadKit, FeedMe, Read You and similar apps, add a
"FreshRSS" or "Google Reader API" account with your RSSListener address, email and password.

## API

All endpoints are under `/api` and accept a session cookie or `Authorization: Bearer <token>`
(create tokens in Settings → Apps & API). Cookie-authenticated requests that change data
must send `X-Requested-With: rsslistener`.

```bash
TOKEN=rdr_...
# Find the feeds behind a site, then subscribe to one
curl -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://example.com"}' http://localhost:8080/api/discover
curl -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"kind":"feed","url":"https://example.com/feed.xml","folder":"News"}' http://localhost:8080/api/subscriptions
# Search unread articles
curl -H "Authorization: Bearer $TOKEN" 'http://localhost:8080/api/items?q=climate%20-sports&unread=1'
# Push an item into a push source
curl -X POST -H 'content-type: application/json' \
  -d '{"title":"Deploy finished","url":"https://ci.example/run/42"}' http://localhost:8080/push/<token>
```

See [docs/API.md](docs/API.md) for the full list, webhook payloads and signature checks.

## Development

```bash
npm run typecheck                       # server and web
npm test                                # unit and integration tests (vitest)
npm run build:web && npm run test:e2e   # browser end-to-end checks (Playwright + Chromium)
```

Project layout: `src/` server (see the module map in PLAN.md), `web/` the React app and
service worker, `test/` tests, `scripts/` tooling.

## Security and privacy notes

- Article HTML is sanitized with an allowlist; scripts, event handlers, `javascript:` URLs
  and known tracking pixels are removed. Embeds are limited to known players.
- Every outbound fetch (feeds, pages, media, webhooks, push, user AI endpoints) checks the
  resolved address and refuses private networks unless `ALLOW_PRIVATE_NETWORKS=true`.
- API keys, webhook secrets and AI credentials are encrypted at rest. Passwords use scrypt.
- Users can export all of their data and delete their account. Administrators can block
  domains, which also removes stored content from them.
- Report security issues privately to the maintainers rather than in public issues.

## License

RSSListener is proprietary software, like Inoreader: all rights are reserved. See
[LICENSE](LICENSE). The open-source packages it uses keep their own licenses (all of them
are permissive: MIT, ISC, BSD, Apache-2.0 and similar).
