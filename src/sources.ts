import fs from "node:fs";
import path from "node:path";
import type { App } from "./app.js";
import { now, parseJson } from "./db/db.js";
import type { ParsedFeed, RawEntry, SourceKind, SourceRow } from "./core/types.js";
import { FetchError, SsrfError, decodeBody, httpFetch, type FetchResult } from "./ingest/fetch.js";
import { NotAFeedError, detectFormat, parseFeed } from "./ingest/parsers/index.js";
import { COMMON_FEED_PATHS, discoverFeeds } from "./ingest/discovery.js";
import { resolvePlatform, type SourceOption } from "./ingest/resolvers.js";
import { computeSchedule, withJitter } from "./ingest/scheduler.js";
import { PRESETS, autoExtract, detectChange, extractWithSelectors, type ChangeState, type WebpageConfig } from "./ingest/webpage.js";
import { extractEmbedded, type EmbeddedData } from "./ingest/embedded.js";
import { bskyFeedUrl, bskyProfileUrl, parseBlueskyFeed } from "./ingest/bluesky.js";
import { browserAvailable, looksLikeChallenge, renderPage, screenshotDiffRatio } from "./ingest/browser.js";
import { isAllowed, parseRobots } from "./ingest/robots.js";
import { extractArticle, extractPageMeta, parseDom } from "./normalize/readability.js";
import { absolutize, sourceKeyUrl } from "./normalize/urls.js";
import { cleanTitle } from "./normalize/text.js";
import { kvGet, kvSet } from "./util/kv.js";
import { randomToken } from "./util/crypto.js";
import { log } from "./log.js";
import { metrics } from "./metrics.js";

export const POLLED_KINDS: SourceKind[] = ["feed", "webpage", "bluesky"];

interface FetchOutcome {
  notModified?: boolean;
  feed?: ParsedFeed;
  etag?: string;
  lastModified?: string;
  permanentRedirect?: string;
  minIntervalS?: number;
  hubs?: string[];
  selfUrl?: string;
  state?: Record<string, unknown>;
  status?: number;
  warning?: string;
  via?: "poll" | "webpage";
}

function linkHeader(headers: Record<string, string>, rel: string): string[] {
  const h = headers["link"];
  if (!h) return [];
  return h
    .split(/,(?=\s*<)/)
    .map((p) => p.match(/<([^>]+)>\s*;(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m && new RegExp(`rel\\s*=\\s*"?[^";]*\\b${rel}\\b`, "i").test(m[2]))
    .map((m) => m[1]);
}

export class Sources {
  constructor(private app: App) {}

  private get db() {
    return this.app.db;
  }

  get(id: number): SourceRow | undefined {
    return this.db.get<SourceRow>("SELECT * FROM sources WHERE id=?", id);
  }

  fetchText = async (url: string): Promise<string> => {
    const res = await this.app.limiter.run(url, () => httpFetch(url, { ...this.app.fetchOptions(), accept: "text/html,application/xhtml+xml,application/json,*/*;q=0.8" }));
    return decodeBody(res.body, res.contentType);
  };

  // ─── discovery & subscription ────────────────────────────────────────────

  async discover(input: string): Promise<SourceOption[]> {
    let url = input.trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
    const platform = await resolvePlatform(url, { fetchText: this.fetchText, bridges: this.app.cfg.bridges });
    if (platform) return platform;
    const res = await this.app.limiter.run(url, () => httpFetch(url, this.app.fetchOptions()));
    const body = decodeBody(res.body, res.contentType);
    const format = detectFormat(body);
    if (format !== "html" && format !== "unknown") {
      const feed = parseFeed(body, res.url);
      return [{ kind: "feed", url: res.url, title: cleanTitle(feed.title) || undefined, note: `${format.toUpperCase()} feed · ${feed.entries.length} items` }];
    }
    const options: SourceOption[] = discoverFeeds(body, res.url).map((c) => ({ kind: "feed" as const, url: c.url, title: c.title, note: "Discovered feed" }));
    if (!options.length && format === "html") {
      const origin = new URL(res.url).origin;
      const probes = await Promise.allSettled(
        COMMON_FEED_PATHS.slice(0, 6).map(async (p) => {
          const r = await httpFetch(origin + p, { ...this.app.fetchOptions(), timeoutMs: 8000, maxBytes: 5 * 1024 * 1024 });
          const fmt = detectFormat(decodeBody(r.body, r.contentType));
          if (fmt === "html" || fmt === "unknown") throw new Error("not a feed");
          return r.url;
        }),
      );
      for (const p of probes) if (p.status === "fulfilled" && !options.some((o) => o.url === p.value)) options.push({ kind: "feed", url: p.value, note: "Feed found at a common path" });
    }
    const title = format === "html" ? extractPageMeta(parseDom(body), res.url).title : undefined;
    const data = format === "html" ? extractEmbedded(body, res.url) : undefined;
    options.push(
      {
        kind: "webpage",
        url: res.url,
        title,
        config: { mode: "auto" },
        note: data && data.entries.length >= 3 ? `Create a feed from this page (${data.entries.length} articles found in the page's data)` : "Create a feed from this page (automatic extraction)",
      },
      { kind: "webpage", url: res.url, title, config: { mode: "change", minChange: 20, intervalMinutes: 60 }, note: "Watch this page for changes" },
    );
    return options;
  }

  findOrCreate(kind: SourceKind, url: string, config: Record<string, unknown> = {}, owner: number | null = null, title = ""): SourceRow {
    const keyBase = kind === "webpage" ? `${kind}:${String(config.mode ?? "auto")}:${sourceKeyUrl(url)}:${JSON.stringify(config.selectors ?? config.changeSelector ?? "")}` : `${kind}:${sourceKeyUrl(url)}`;
    const key = owner ? `${keyBase}#u${owner}` : keyBase;
    const existing = this.db.get<SourceRow>("SELECT * FROM sources WHERE key=?", key);
    if (existing) return existing;
    const t = now();
    const r = this.db.run(
      `INSERT INTO sources(kind, url, key, owner_user_id, title, config, next_fetch_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      kind,
      url,
      key,
      owner,
      title,
      JSON.stringify(config),
      POLLED_KINDS.includes(kind) ? t : Number.MAX_SAFE_INTEGER,
      t,
      t,
    );
    return this.get(r.lastInsertRowid)!;
  }

  subscribe(userId: number, opt: SourceOption, extra: { folder?: string; title?: string; options?: Record<string, unknown> } = {}) {
    if (!POLLED_KINDS.includes(opt.kind)) throw new Error(`cannot subscribe to ${opt.kind} sources directly`);
    const url = new URL(opt.url).toString();
    const source = this.findOrCreate(opt.kind, url, opt.config ?? {}, null, opt.title ?? "");
    if (source.status === "blocked") throw new Error("this source is blocked on this server");
    this.db.run(
      `INSERT INTO subscriptions(user_id, source_id, title, folder, options, created_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(user_id, source_id) DO UPDATE SET folder=COALESCE(excluded.folder, folder), title=COALESCE(excluded.title, title)`,
      userId,
      source.id,
      extra.title ?? null,
      extra.folder ?? null,
      JSON.stringify(extra.options ?? {}),
      now(),
    );
    const sub = this.db.get<{ id: number }>("SELECT id FROM subscriptions WHERE user_id=? AND source_id=?", userId, source.id)!;
    const backfilled = this.app.pipeline.backfill(userId, source.id);
    if (!source.last_success_at || backfilled === 0) this.refresh(source.id, 10);
    this.app.users.audit(userId, "subscribe", { sourceId: source.id, url });
    return { subscriptionId: sub.id, source: this.get(source.id)! };
  }

  unsubscribe(userId: number, subscriptionId: number): void {
    const sub = this.db.get<{ source_id: number }>("SELECT source_id FROM subscriptions WHERE id=? AND user_id=?", subscriptionId, userId);
    if (!sub) return;
    this.db.tx(() => {
      this.db.run("DELETE FROM subscriptions WHERE id=?", subscriptionId);
      // Keep starred/tagged items; drop the rest of this user's state for that source.
      this.db.run(
        `DELETE FROM user_items WHERE user_id=? AND source_id=? AND starred=0
         AND item_id NOT IN (SELECT item_id FROM item_tags WHERE user_id=?)`,
        userId,
        sub.source_id,
        userId,
      );
    });
    this.app.users.audit(userId, "unsubscribe", { sourceId: sub.source_id });
  }

  /** Private, per-user sources (newsletters, uploads, saved pages, push endpoints). */
  privateSource(userId: number, kind: SourceKind, keyPart: string, title: string, folder: string, url?: string): SourceRow {
    const key = `${kind}:${userId}:${keyPart.toLowerCase()}`;
    let src = this.db.get<SourceRow>("SELECT * FROM sources WHERE key=?", key);
    if (!src) {
      const t = now();
      const r = this.db.run(
        `INSERT INTO sources(kind, url, key, owner_user_id, title, next_fetch_at, created_at, updated_at, push_token) VALUES (?,?,?,?,?,?,?,?,?)`,
        kind,
        url ?? `rsslistener://${kind}/${encodeURIComponent(keyPart)}`,
        key,
        userId,
        title,
        Number.MAX_SAFE_INTEGER,
        t,
        t,
        kind === "push" ? randomToken(24) : null,
      );
      src = this.get(r.lastInsertRowid)!;
    }
    this.db.run(
      "INSERT OR IGNORE INTO subscriptions(user_id, source_id, folder, options, created_at) VALUES (?,?,?,?,?)",
      userId,
      src.id,
      folder,
      "{}",
      now(),
    );
    return src;
  }

  refresh(sourceId: number, priority = 5): void {
    this.app.queue.enqueue("fetch", { sourceId }, { dedupeKey: `fetch:${sourceId}`, priority, maxAttempts: 1 });
  }

  /** Scheduler tick: enqueue fetches for due sources that have subscribers. */
  scheduleDue(limit = this.app.cfg.scheduler.batch): number {
    const t = now();
    const due = this.db.all<{ id: number; tier: string }>(
      `SELECT id, tier FROM sources
       WHERE status IN ('active','error') AND kind IN ('feed','webpage','bluesky') AND next_fetch_at <= ?
         AND EXISTS (SELECT 1 FROM subscriptions WHERE source_id = sources.id)
       ORDER BY next_fetch_at LIMIT ?`,
      t,
      limit,
    );
    const prio: Record<string, number> = { hot: 4, realtime: 3, normal: 2, cold: 1, error: 0 };
    for (const s of due) {
      this.app.queue.enqueue("fetch", { sourceId: s.id }, { dedupeKey: `fetch:${s.id}`, priority: prio[s.tier] ?? 1, maxAttempts: 1 });
      // Provisional reschedule so a crashed fetch does not get re-enqueued every tick.
      this.db.run("UPDATE sources SET next_fetch_at=? WHERE id=?", t + 15 * 60_000, s.id);
    }
    return due.length;
  }

  // ─── fetching ────────────────────────────────────────────────────────────

  async fetch(sourceId: number): Promise<void> {
    const source = this.get(sourceId);
    if (!source || !["active", "error"].includes(source.status)) return;
    const started = now();
    const stopTimer = metrics.fetchSeconds.startTimer({ kind: source.kind });
    try {
      let out: FetchOutcome;
      if (source.kind === "feed") out = await this.fetchFeed(source);
      else if (source.kind === "webpage") out = await this.fetchWebpage(source);
      else if (source.kind === "bluesky") out = await this.fetchBluesky(source);
      else return;
      this.onSuccess(source, out, started);
      metrics.fetches.inc({ kind: source.kind, outcome: out.notModified ? "not_modified" : "ok" });
    } catch (e) {
      this.onError(source, e);
      metrics.fetches.inc({ kind: source.kind, outcome: e instanceof FetchError && e.status ? `http_${e.status}` : "error" });
    } finally {
      stopTimer();
    }
  }

  private async get304(source: SourceRow, accept?: string): Promise<FetchResult> {
    return this.app.limiter.run(source.url, () =>
      httpFetch(source.url, { ...this.app.fetchOptions(), etag: source.etag, lastModified: source.last_modified, accept }),
    );
  }

  private async fetchFeed(source: SourceRow): Promise<FetchOutcome> {
    const res = await this.get304(source);
    const common = {
      etag: res.etag,
      lastModified: res.lastModified,
      permanentRedirect: res.permanentRedirect,
      status: res.status,
      minIntervalS: res.maxAgeS && res.maxAgeS < 86400 ? res.maxAgeS : undefined,
    };
    if (res.notModified) return { ...common, notModified: true };
    const body = decodeBody(res.body, res.contentType);
    let feed: ParsedFeed;
    try {
      feed = parseFeed(body, res.url);
    } catch (e) {
      if (e instanceof NotAFeedError && e.looksLikeHtml) {
        const found = discoverFeeds(body, res.url)[0];
        if (found && sourceKeyUrl(found.url) !== sourceKeyUrl(source.url)) {
          // The site moved its feed: follow the advertised one.
          return { ...common, permanentRedirect: found.url, warning: `URL served HTML; switched to discovered feed ${found.url}` };
        }
      }
      throw e;
    }
    const hubs = [...feed.hubs, ...linkHeader(res.headers, "hub")];
    const self = feed.selfUrl ?? linkHeader(res.headers, "self")[0];
    const hint = Math.max(feed.ttlMinutes ? feed.ttlMinutes * 60 : 0, feed.updatePeriodSeconds ?? 0, common.minIntervalS ?? 0);
    return { ...common, feed, hubs, selfUrl: self, minIntervalS: hint ? Math.min(hint, 24 * 3600) : undefined, via: "poll" };
  }

  async robotsAllowed(url: string): Promise<boolean> {
    let origin: string;
    try {
      const u = new URL(url);
      origin = u.origin;
    } catch {
      return false;
    }
    const key = `robots:${origin}`;
    let body = kvGet(this.db, key);
    if (body === undefined) {
      try {
        const res = await httpFetch(`${origin}/robots.txt`, { ...this.app.fetchOptions(), acceptErrors: true, maxBytes: 512 * 1024, timeoutMs: 10_000, accept: "text/plain,*/*" });
        body = res.status >= 500 ? "User-agent: *\nDisallow: /" : res.status >= 400 ? "" : decodeBody(res.body, res.contentType);
      } catch {
        body = "";
      }
      kvSet(this.db, key, body, 24 * 3600_000);
    }
    const u = new URL(url);
    return isAllowed(parseRobots(body), this.app.cfg.fetch.userAgent, u.pathname + u.search);
  }

  private async fetchWebpage(source: SourceRow): Promise<FetchOutcome> {
    const cfg = parseJson<WebpageConfig & { intervalMinutes?: number }>(source.config, {});
    const state = parseJson<Record<string, any>>(source.state, {});
    if (!(await this.robotsAllowed(source.url))) throw new FetchError("disallowed by robots.txt", 403);
    const mode = cfg.mode ?? "auto";
    let useBrowser = cfg.render === "browser" && this.app.cfg.browser.enabled && browserAvailable();
    let html = "";
    let finalUrl = source.url;
    let screenshot: Buffer | undefined;
    let res: FetchResult | undefined;
    let embedded: EmbeddedData | undefined;
    // Cheaper step before a headless browser: many JavaScript-built pages ship their content as
    // structured data (JSON-LD, Next.js page data) in the plain HTML. If that is enough, skip the browser.
    // Selector mode needs the rendered page, and screenshots need the browser.
    const tryEmbeddedFirst = useBrowser && !cfg.ignoreEmbedded && mode !== "selectors" && !cfg.visual && !(state.needsBrowserUntil > now());
    if (tryEmbeddedFirst) {
      try {
        const plain = await this.app.limiter.run(source.url, () => httpFetch(source.url, { ...this.app.fetchOptions(), accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" }));
        const plainHtml = decodeBody(plain.body, plain.contentType);
        const data = extractEmbedded(plainHtml, plain.url);
        const enough = mode === "auto" ? data.entries.length >= 3 : data.facts.length > 0;
        if (enough && !looksLikeChallenge(plain.status, plainHtml)) {
          useBrowser = false;
          html = plainHtml;
          finalUrl = plain.url;
          embedded = data;
          res = plain;
          state.renderedWith = "embedded-data";
        } else {
          // Not enough: use the browser, and don't re-check for a day.
          state.needsBrowserUntil = now() + 24 * 3600_000;
        }
      } catch {
        /* fall through to the browser */
      }
    }
    if (html) {
      /* already fetched above */
    } else if (useBrowser) {
      state.renderedWith = "browser";
      const r = await this.app.limiter.run(source.url, () =>
        renderPage(source.url, { userAgent: this.app.cfg.fetch.userAgent, allowPrivate: this.app.cfg.fetch.allowPrivateNetworks, screenshot: !!cfg.visual }),
      );
      html = r.html;
      finalUrl = r.url;
      screenshot = r.screenshot;
    } else {
      res = await this.app.limiter.run(source.url, () =>
        httpFetch(source.url, { ...this.app.fetchOptions(), etag: source.etag, lastModified: source.last_modified, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", acceptErrors: true }),
      );
      if (res.notModified) return { notModified: true, status: 304 };
      html = decodeBody(res.body, res.contentType);
      finalUrl = res.url;
      if (looksLikeChallenge(res.status, html)) {
        if (this.app.cfg.browser.enabled && browserAvailable()) {
          const r = await renderPage(source.url, { userAgent: this.app.cfg.fetch.userAgent, allowPrivate: this.app.cfg.fetch.allowPrivateNetworks });
          html = r.html;
        } else throw new FetchError("blocked by an anti-bot challenge (enable BROWSER_RENDERING to try a real browser)", res.status);
      } else if (res.status >= 400) throw new FetchError(`HTTP ${res.status}`, res.status, res.retryAfterMs);
    }
    const meta = extractPageMeta(parseDom(html), finalUrl);
    let entries: RawEntry[] = [];
    let warning: string | undefined;
    if (!embedded && !cfg.ignoreEmbedded && mode !== "selectors") embedded = extractEmbedded(html, finalUrl);
    if (mode === "selectors") {
      const sel = cfg.selectors ?? (cfg.preset ? PRESETS[cfg.preset] : undefined);
      entries = sel ? extractWithSelectors(html, finalUrl, sel) : [];
      if (!entries.length) {
        state.selectorFailures = (state.selectorFailures ?? 0) + 1;
        if (state.selectorFailures >= 3) {
          entries = autoExtract(html, finalUrl);
          warning = "CSS selectors matched nothing for 3 fetches; fell back to automatic extraction. The site layout probably changed.";
        }
      } else state.selectorFailures = 0;
    } else if (mode === "auto") {
      entries = chooseEntries(autoExtract(html, finalUrl), embedded?.entries ?? []);
      if (!entries.length) warning = "No repeating article list found on the page. Try change detection or CSS selectors.";
    } else {
      const result = detectChange(html, finalUrl, (state.change ?? {}) as ChangeState, cfg, now(), embedded?.facts ?? []);
      const st = result.state;
      if (st.text && st.text.length > 200_000) st.text = st.text.slice(0, 200_000);
      state.change = st;
      if (result.entry) entries.push(result.entry);
      if (cfg.visual && screenshot) {
        const file = path.join(this.app.cfg.dataDir, "snapshots", `${source.id}.png`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (fs.existsSync(file)) {
          const ratio = await screenshotDiffRatio(fs.readFileSync(file), screenshot);
          if (ratio > (cfg.visualThreshold ?? 0.02)) {
            entries.push({
              guid: `visual:${source.id}:${now()}`,
              url: finalUrl,
              title: `${meta.title ?? "Page"}: visual change (${(ratio * 100).toFixed(1)}% of pixels)`,
              contentHtml: `<p>The rendered page changed visually by ${(ratio * 100).toFixed(1)}%.</p>`,
              published: now(),
              kind: "change",
            });
          }
        }
        fs.writeFileSync(file, screenshot);
      }
    }
    if (!source.title && meta.title) this.db.run("UPDATE sources SET title=? WHERE id=?", meta.title, source.id);
    return {
      feed: { format: "html", title: meta.title, siteUrl: finalUrl, iconUrl: meta.icon, lang: meta.lang, hubs: [], entries },
      etag: res?.etag,
      lastModified: res?.lastModified,
      status: res?.status ?? 200,
      state,
      warning,
      minIntervalS: (cfg.intervalMinutes ?? (mode === "change" ? 60 : 0)) * 60 || undefined,
      via: "webpage",
    };
  }

  private async fetchBluesky(source: SourceRow): Promise<FetchOutcome> {
    const cfg = parseJson<{ actor?: string }>(source.config, {});
    const actor = cfg.actor ?? source.url.split("/profile/")[1];
    if (!actor) throw new FetchError("missing Bluesky actor");
    const opts = { ...this.app.fetchOptions(), accept: "application/json" };
    const feedJson = JSON.parse(decodeBody((await this.app.limiter.run(BSKY, () => httpFetch(bskyFeedUrl(actor), opts))).body));
    let profile: any;
    if (!source.title || !source.last_success_at || now() - (source.last_success_at ?? 0) > 86400_000) {
      profile = JSON.parse(decodeBody((await httpFetch(bskyProfileUrl(actor), opts)).body));
    }
    return { feed: parseBlueskyFeed(feedJson, profile), status: 200, via: "poll" };
  }

  /** Move subscribers of `from` to `to` (after a permanent redirect), then retire `from`. */
  private mergeInto(from: SourceRow, to: SourceRow): void {
    const db = this.db;
    const users = db.all<{ user_id: number }>("SELECT user_id FROM subscriptions WHERE source_id=?", from.id);
    db.tx(() => {
      db.run(
        `INSERT OR IGNORE INTO subscriptions(user_id, source_id, title, folder, options, created_at)
         SELECT user_id, ?, title, folder, options, created_at FROM subscriptions WHERE source_id=?`,
        to.id,
        from.id,
      );
      db.run("DELETE FROM subscriptions WHERE source_id=?", from.id);
      db.run("UPDATE sources SET status='merged', config=json_set(config, '$.mergedInto', ?), next_fetch_at=?, updated_at=? WHERE id=?", to.id, Number.MAX_SAFE_INTEGER, now(), from.id);
    });
    for (const u of users) this.app.pipeline.backfill(u.user_id, to.id);
    log.info({ from: from.id, into: to.id }, "source redirected to an existing source; merged");
  }

  private onSuccess(source: SourceRow, out: FetchOutcome, started: number): void {
    const db = this.db;
    const t = now();
    let url = source.url;
    if (out.permanentRedirect && out.permanentRedirect !== source.url) {
      const newKey = source.key.replace(sourceKeyUrl(source.url), sourceKeyUrl(out.permanentRedirect));
      const target = db.get<SourceRow>("SELECT * FROM sources WHERE key=? AND id != ?", newKey, source.id);
      if (!target) {
        db.run("UPDATE sources SET url=?, key=? WHERE id=?", out.permanentRedirect, newKey, source.id);
        url = out.permanentRedirect;
        log.info({ source: source.id, to: url }, "source moved permanently");
      } else {
        // The new location is already a known source: merge subscribers into it and retire this one.
        this.mergeInto(source, target);
        source = target;
        url = target.url;
      }
    }
    let stats;
    if (out.feed) {
      const f = out.feed;
      stats = this.app.pipeline.ingest(source, f.entries, {
        via: out.via ?? "poll",
        receivedAt: started,
        feedLang: f.lang,
        siteUrl: f.siteUrl ? absolutize(f.siteUrl, url) : undefined,
        feedUrl: url,
        defaultKind: f.podcast ? "podcast" : undefined,
        initial: !source.last_success_at,
      });
      db.run(
        `UPDATE sources SET title=CASE WHEN ? != '' THEN ? ELSE title END, site_url=COALESCE(?, site_url), description=COALESCE(?, description), icon_url=COALESCE(?, icon_url) WHERE id=?`,
        cleanTitle(f.title) ?? "",
        cleanTitle(f.title) ?? "",
        f.siteUrl ? absolutize(f.siteUrl, url) ?? null : null,
        f.description ? f.description.slice(0, 1000) : null,
        f.iconUrl ? absolutize(f.iconUrl, url) ?? null : null,
        source.id,
      );
    }
    const recent = db.all<{ p: number }>("SELECT published_at p FROM items WHERE source_id=? ORDER BY published_at DESC LIMIT 11", source.id).map((r) => r.p);
    const subscribers = db.get<{ n: number }>("SELECT COUNT(*) n FROM subscriptions WHERE source_id=?", source.id)?.n ?? 0;
    const cfg = parseJson<{ intervalMinutes?: number }>(source.config, {});
    const websubActive = source.websub_state === "active" && (source.websub_lease_until ?? 0) > t;
    const sched = computeSchedule({
      recentDates: recent,
      subscribers,
      minIntervalS: out.minIntervalS ?? source.min_interval_s,
      websubActive,
      fixedIntervalS: source.kind === "webpage" ? (cfg.intervalMinutes ?? 60) * 60 : undefined,
    });
    db.run(
      `UPDATE sources SET etag=COALESCE(?, etag), last_modified=COALESCE(?, last_modified), last_fetch_at=?, last_success_at=?, last_status=?,
         error_count=0, last_error=?, status='active', tier=?, fetch_interval_s=?, min_interval_s=COALESCE(?, min_interval_s), next_fetch_at=?,
         state=COALESCE(?, state), updated_at=? WHERE id=?`,
      out.notModified ? null : out.etag ?? null,
      out.notModified ? null : out.lastModified ?? null,
      t,
      t,
      out.status ?? 200,
      out.warning ?? null,
      sched.tier,
      sched.intervalS,
      out.minIntervalS ?? null,
      t + withJitter(sched.intervalS) * 1000,
      out.state ? JSON.stringify(out.state) : null,
      t,
      source.id,
    );
    if (out.hubs?.length && this.app.cfg.publicUrlConfigured && !websubActive && source.websub_state !== "pending") {
      db.run("UPDATE sources SET websub_hub=?, websub_topic=? WHERE id=?", out.hubs[0], out.selfUrl ?? url, source.id);
      this.app.queue.enqueue("websub", { sourceId: source.id, mode: "subscribe" }, { dedupeKey: `websub:${source.id}` });
    }
    if (stats && (stats.new || stats.updated)) log.info({ source: source.id, ...stats, itemIds: undefined }, "fetched");
  }

  private onError(source: SourceRow, e: unknown): void {
    const t = now();
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof SsrfError) {
      this.db.run("UPDATE sources SET status='blocked', last_error=?, last_fetch_at=? WHERE id=?", msg, t, source.id);
      return;
    }
    const status = e instanceof FetchError ? e.status : undefined;
    if (status === 410) {
      this.db.run("UPDATE sources SET status='dead', last_error='410 Gone: the publisher removed this feed', last_status=410, last_fetch_at=? WHERE id=?", t, source.id);
      return;
    }
    const errors = source.error_count + 1;
    const sched = computeSchedule({ recentDates: [], subscribers: 0, errorCount: errors, retryAfterMs: e instanceof FetchError ? e.retryAfterMs : undefined });
    this.db.run(
      `UPDATE sources SET error_count=?, last_error=?, last_status=?, last_fetch_at=?, status=?, tier='error', next_fetch_at=?, updated_at=? WHERE id=?`,
      errors,
      msg.slice(0, 500),
      status ?? null,
      t,
      errors >= 3 ? "error" : "active",
      t + sched.intervalS * 1000,
      t,
      source.id,
    );
    log.debug({ source: source.id, err: msg, errors }, "fetch failed");
  }

  /** Readability full-text extraction for an item (subscription option or rule action). */
  async fullText(itemId: number): Promise<boolean> {
    const item = this.db.get<{ url: string | null }>("SELECT url FROM items WHERE id=?", itemId);
    if (!item?.url) return false;
    if (!(await this.robotsAllowed(item.url))) return false;
    const res = await this.app.limiter.run(item.url, () => httpFetch(item.url!, { ...this.app.fetchOptions(), accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" }));
    const art = extractArticle(decodeBody(res.body, res.contentType), res.url);
    if (!art || art.text.length < 200) return false;
    this.db.tx(() => {
      this.db.run("UPDATE item_bodies SET full_html=?, full_text_at=? WHERE item_id=?", art.html, now(), itemId);
      const row = this.db.get<{ title: string; author: string | null; url: string | null }>("SELECT title, author, url FROM items WHERE id=?", itemId)!;
      this.db.run("DELETE FROM items_fts WHERE rowid=?", itemId);
      this.db.run("INSERT INTO items_fts(rowid, title, author, body, url) VALUES (?,?,?,?,?)", itemId, row.title, row.author ?? "", art.text, row.url ?? "");
    });
    return true;
  }
}

const BSKY = "https://public.api.bsky.app/";

/**
 * Pick between the list found in the visible page and the list in the page's structured data.
 * Structured data has reliable dates, authors and images, so it wins unless it is much shorter;
 * otherwise it fills in what the visible list lacks.
 */
export function chooseEntries(fromPage: RawEntry[], fromData: RawEntry[]): RawEntry[] {
  if (fromData.length >= 3 && fromData.length >= fromPage.length * 0.5) return fromData;
  if (!fromData.length) return fromPage;
  const byUrl = new Map(fromData.map((e) => [e.url, e]));
  return fromPage.map((e) => {
    const d = byUrl.get(e.url);
    return d ? { ...e, published: e.published ?? d.published, author: e.author ?? d.author, imageUrl: e.imageUrl ?? d.imageUrl, text: e.text ?? d.text } : e;
  });
}
