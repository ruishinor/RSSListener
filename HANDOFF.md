# Handoff

State of the work on branch `charlie/ecstatic-galileo-wre59k` (draft PR #1 into `main`).
Written so the next session can continue without the earlier conversation.

## Checks at handoff

- `npm run typecheck` (server and web): clean
- `npx vitest run`: 8 files, 139 tests pass
- `npm run build:web`: OK
- `npm run test:e2e`: last run passed (14 checks) **before** the plain-English UI pass.
  The UI text changed since then, so run it again (see "Still to do").

## Done in this round (the user's last request)

1. **`main` branch and PR.** `main` exists (empty first commit). PR #1 is open as a draft.
   The user must set the default branch to `main` in GitHub Settings: the API refused it here.
2. **Scratchpad work committed.** Dev scripts in `scripts/dev/`, screenshots in
   `docs/screenshots/`. Data folders with keys and databases were left out on purpose.
3. **License.** Proprietary, all rights reserved, like Inoreader (`LICENSE`,
   `package.json`). Note: the GitHub repository is public; make it private if the code
   should not be visible.
4. **AI is provider-agnostic, with Claude as one example** (`src/config.ts`, `src/ai/`).
   - Server AIs: `AI_API` (`openai` = any OpenAI-compatible API, `anthropic` = Claude),
     `AI_URL`, `AI_MODEL`, `AI_KEY`, `AI_NAME`. Several: `AI_1_*` … `AI_9_*`, tried in order.
     Ids are `server:0` … `server:9`; user keys are `cred:N`; `extractive` is always last.
   - Speech to text: `AI_TRANSCRIBE_URL` / `_MODEL` / `_KEY` (any Whisper-compatible API).
   - `GET /api/ai/providers` returns `{chain, available}`. Results carry `providerName`.
   - Docs updated: `.env.example`, `docker-compose.yml`, `README.md`, `PLAN.md`, `GOAL.md`, `docs/API.md`.
5. **Plain English and (i) info tips.** `web/src/InfoTip.tsx` has `InfoTip`, `Hint` and
   `SearchHelp` (hover, focus or tap; Escape closes). Help paragraphs moved into tips on all
   screens. New words: monitors are "alerts", webhooks are "Send to apps", digests are
   "Email summaries", output feeds are "Share as a feed", Google Reader API is
   "Other reader apps". `web/src/StreamPicker.tsx` replaces typed stream ids.
6. **Export, server side done and tested** (`src/delivery/export.ts`, `test/export.test.ts`):
   - `GET /api/export/items?stream&q&format=html|md|csv|json&content=full|summary|titles&limit&unread=1&title`
     Add `view=1` (html only) to open a printable page in the browser for "Save as PDF".
   - `GET /api/export/items/:id?format=md|html|json[&view=1]` (Markdown has front matter for notes apps)
   - `GET /api/export/subscriptions?format=opml|csv&folder=`
   - `GET /api/export/rules`, `POST /api/import/rules` (JSON body or file upload)
   - `GET /api/export/all`: one ZIP with README.txt, kept articles (html, md, csv),
     subscriptions (opml, csv), rules.json, account.json and kept original uploads.
   - CSV cells are protected against spreadsheet formulas; the ZIP writer is in the same file.

## Still to do

1. **Wire the export UI** (components exist in `web/src/Export.tsx`, not yet used):
   - `ItemList.tsx` header: a ⤓ button that opens `ExportDialog` with the current
     `stream`, `q` and list title (needs a new `onExport` prop from `App.tsx`).
   - `Reader.tsx` toolbar: add `<ArticleExport id={view.id} />`.
   - `Sources.tsx` header: "Export" button that opens `SubscriptionsExport` (folders from subs).
   - `Rules.tsx` header: "Export" (`download("/api/export/rules")`) and "Import" (file input,
     POST multipart to `/api/import/rules`, then toast "Added N, skipped M" and `onChanged()`).
   - `Settings.tsx` → Your data: "Download everything (.zip)" (`/api/export/all`), buttons for
     subscriptions, rules and account data, and "Choose articles to export…" that opens
     `ExportDialog` with `pickStream`. Replace the old OPML/JSON links there.
   - CSS for `.choice-cards`, `.choice`, `.choice.on`, `.menu-wrap`, `.menu` (a small popup
     menu under the button) in `web/src/styles.css`.
   - Add the new routes to `docs/API.md`.
2. **FAQ** (task from the user): one source, for example `web/src/faq.ts`, shown in a new
   in-app "Help & FAQ" view (replace the `Help` modal in `App.tsx`; keep keyboard
   shortcuts there; add it to the sidebar footer and the `?` key), and generated into
   `docs/FAQ.md`. Plain English for non-native readers. Topics: what Reader is; adding
   content (feeds, sites without feeds, newsletters, uploads, other apps); reading and
   offline; search, rules and alerts; AI (which providers, privacy, cost, no-AI summary);
   privacy and your data (export, delete); apps and sharing; for server owners (setup,
   AI config, JavaScript-heavy sites, costs).
3. **Verify and ship:** typecheck, tests, `npm run build:web`, `npm run test:e2e` (update
   texts in `scripts/e2e.mjs` if the UI changed: it already uses "Save as alert" and
   "Built-in summary"), fresh screenshots with `E2E_SCREENSHOTS=docs/screenshots npm run test:e2e`,
   commit, push, and update the PR #1 description.

## Answer still owed to the user: is rendering JavaScript-heavy sites worth it?

Moderate value, for a niche. It matters for "watch any page" cases: prices, stock, job
boards and sites that only show content after running scripts. It adds little for normal
feed reading, where most sources publish RSS. It is costly: a headless browser needs a
lot of memory, is slow, and runs into anti-bot measures. Recommendation: keep it optional
and off by default (as now), and add a cheaper middle step first: read data that pages
already embed (JSON-LD, `__NEXT_DATA__` and similar) before starting a browser.

## Rules for the next session

- Push only to `charlie/ecstatic-galileo-wre59k` (and `main` only with the user's OK).
- Commit messages end with the Co-Authored-By and Claude-Session lines used in this branch.
- No model names in commits, PR text or code comments (the default model setting in config is fine).
- Never commit `data/`, `secret.key`, `vapid.json` or database files.
