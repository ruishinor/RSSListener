import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { App } from "../app.js";
import { now } from "../db/db.js";
import { HttpError } from "./server.js";
import type { User } from "../core/types.js";
import { hmac } from "../util/crypto.js";

/**
 * Google Reader–compatible API (the de-facto sync protocol used by Inoreader, FreshRSS and
 * Miniflux), so existing clients — Reeder, NetNewsWire, FeedMe, ReadKit, FocusReader,
 * Fluent RSSListener — can sync with RSSListener.
 */

const READ = "user/-/state/com.google/read";
const STARRED = "user/-/state/com.google/starred";
const READING_LIST = "user/-/state/com.google/reading-list";
const LABEL = "user/-/label/";

export function itemIdLong(id: number): string {
  return `tag:google.com,2005:reader/item/${id.toString(16).padStart(16, "0")}`;
}

export function parseItemId(raw: string): number | undefined {
  const s = raw.trim();
  if (s.startsWith("tag:google.com")) return parseInt(s.split("/").pop()!, 16);
  if (/^-?\d+$/.test(s)) return Number(BigInt.asUintN(64, BigInt(s)));
  if (/^[0-9a-f]{16}$/i.test(s)) return parseInt(s, 16);
  return undefined;
}

/** GReader stream id → our stream/query. */
function streamFor(streamId: string | undefined): { stream?: string; query?: string } {
  const s = (streamId ?? READING_LIST).replace(/^user\/\d+\//, "user/-/");
  if (s === READING_LIST) return { stream: "all" };
  if (s === STARRED) return { stream: "starred" };
  if (s === READ) return { query: "is:read" };
  if (s.startsWith(LABEL)) {
    const name = s.slice(LABEL.length);
    return { query: `(folder:"${name.replace(/"/g, "")}" OR tag:"${name.replace(/"/g, "")}")` };
  }
  if (s.startsWith("feed/")) {
    const rest = s.slice(5);
    return { stream: /^\d+$/.test(rest) ? `feed:${rest}` : undefined, query: /^\d+$/.test(rest) ? undefined : `feed:"${rest}"` };
  }
  return { stream: "all" };
}

function arr(v: unknown): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).map(String);
}

export async function registerGReader(server: FastifyInstance, app: App): Promise<void> {
  const auth = (req: FastifyRequest): User => {
    if (!req.user || (req.authVia !== "greader" && req.authVia !== "token")) throw new HttpError(401, "Unauthorized");
    return req.user;
  };
  const params = (req: FastifyRequest): Record<string, unknown> => ({ ...(req.query as object), ...((req.body as object) ?? {}) });

  server.post("/accounts/ClientLogin", async (req, reply) => {
    const p = params(req) as Record<string, string>;
    const user = app.users.authenticate(p.Email ?? "", p.Passwd ?? "");
    if (!user) return reply.code(401).type("text/plain").send("Error=BadAuthentication\n");
    const { token } = app.users.createApiToken(user.id, `GReader client ${new Date().toISOString().slice(0, 10)}`, "greader");
    app.users.audit(user.id, "greader.login", undefined, req.ip);
    if (p.output === "json") return { SID: token, LSID: token, Auth: token };
    reply.type("text/plain").send(`SID=${token}\nLSID=${token}\nAuth=${token}\n`);
  });
  server.get("/accounts/ClientLogin", async (_req, reply) => reply.code(405).send());

  const G = "/reader/api/0";

  server.get(`${G}/token`, async (req, reply) => {
    const u = auth(req);
    reply.type("text/plain").send(hmac(app.cfg.secretKey, `greader-token:${u.id}`).toString("hex").slice(0, 57));
  });

  server.get(`${G}/user-info`, async (req) => {
    const u = auth(req);
    return { userId: String(u.id), userName: u.email, userProfileId: String(u.id), userEmail: u.email, isBloggerUser: false, signupTimeSec: Math.floor(u.created_at / 1000) };
  });

  server.get(`${G}/subscription/list`, async (req) => {
    const u = auth(req);
    const subs = app.db.all<any>(
      `SELECT s.id, COALESCE(sub.title, NULLIF(s.title,''), s.url) title, s.url, s.site_url, s.icon_url, sub.folder, sub.created_at
       FROM subscriptions sub JOIN sources s ON s.id = sub.source_id WHERE sub.user_id=? ORDER BY title`,
      u.id,
    );
    return {
      subscriptions: subs.map((s) => ({
        id: `feed/${s.id}`,
        title: s.title,
        categories: s.folder ? [{ id: `${LABEL}${s.folder}`, label: s.folder }] : [],
        url: s.url,
        htmlUrl: s.site_url ?? s.url,
        iconUrl: s.icon_url ?? "",
        firstitemmsec: String(s.created_at),
      })),
    };
  });

  server.post(`${G}/subscription/quickadd`, async (req) => {
    const u = auth(req);
    const url = String(params(req).quickadd ?? "").replace(/^feed\//, "");
    const options = await app.sources.discover(url);
    const opt = options.find((o) => o.kind !== "webpage") ?? options[0];
    if (!opt) return { numResults: 0, query: url };
    const r = app.sources.subscribe(u.id, opt);
    return { numResults: 1, query: url, streamId: `feed/${r.source.id}`, streamName: r.source.title };
  });

  server.post(`${G}/subscription/edit`, async (req, reply) => {
    const u = auth(req);
    const p = params(req);
    const ac = String(p.ac ?? "edit");
    for (const s of arr(p.s)) {
      const raw = s.replace(/^feed\//, "");
      let sourceId = /^\d+$/.test(raw) ? Number(raw) : undefined;
      if (ac === "subscribe") {
        const opt = sourceId ? undefined : (await app.sources.discover(raw)).find((o) => o.kind !== "webpage");
        if (opt) sourceId = app.sources.subscribe(u.id, opt, { title: p.t ? String(p.t) : undefined }).source.id;
      }
      const sub = sourceId ? app.db.get<{ id: number }>("SELECT id FROM subscriptions WHERE user_id=? AND source_id=?", u.id, sourceId) : undefined;
      if (!sub) continue;
      if (ac === "unsubscribe") {
        app.sources.unsubscribe(u.id, sub.id);
        continue;
      }
      if (p.t) app.db.run("UPDATE subscriptions SET title=? WHERE id=?", String(p.t), sub.id);
      const add = arr(p.a).find((a) => a.includes("/label/"));
      if (add) app.db.run("UPDATE subscriptions SET folder=? WHERE id=?", add.split("/label/")[1], sub.id);
      else if (arr(p.r).some((r) => r.includes("/label/"))) app.db.run("UPDATE subscriptions SET folder=NULL WHERE id=?", sub.id);
    }
    reply.type("text/plain").send("OK");
  });

  server.get(`${G}/tag/list`, async (req) => {
    const u = auth(req);
    const folders = app.db.all<{ folder: string }>("SELECT DISTINCT folder FROM subscriptions WHERE user_id=? AND folder IS NOT NULL", u.id);
    const tags = app.db.all<{ name: string }>("SELECT name FROM tags WHERE user_id=?", u.id);
    return {
      tags: [
        { id: STARRED },
        ...folders.map((f) => ({ id: `${LABEL}${f.folder}`, type: "folder" })),
        ...tags.filter((t) => !folders.some((f) => f.folder === t.name)).map((t) => ({ id: `${LABEL}${t.name}`, type: "tag" })),
      ],
    };
  });

  server.get(`${G}/unread-count`, async (req) => {
    const u = auth(req);
    const rows = app.db.all<{ source_id: number; folder: string | null; n: number; newest: number }>(
      `SELECT ui.source_id, sub.folder, COUNT(*) n, MAX(ui.published_at) newest FROM user_items ui
       LEFT JOIN subscriptions sub ON sub.user_id = ui.user_id AND sub.source_id = ui.source_id
       WHERE ui.user_id=? AND ui.read=0 AND ui.hidden=0 AND ui.origin='sub' GROUP BY ui.source_id`,
      u.id,
    );
    const folders = new Map<string, { n: number; newest: number }>();
    let total = 0;
    let newestAll = 0;
    for (const r of rows) {
      total += r.n;
      newestAll = Math.max(newestAll, r.newest);
      if (r.folder) {
        const f = folders.get(r.folder) ?? { n: 0, newest: 0 };
        folders.set(r.folder, { n: f.n + r.n, newest: Math.max(f.newest, r.newest) });
      }
    }
    const usec = (ms: number) => String(ms * 1000);
    return {
      max: 10000,
      unreadcounts: [
        { id: READING_LIST, count: total, newestItemTimestampUsec: usec(newestAll) },
        ...[...folders].map(([f, v]) => ({ id: `${LABEL}${f}`, count: v.n, newestItemTimestampUsec: usec(v.newest) })),
        ...rows.map((r) => ({ id: `feed/${r.source_id}`, count: r.n, newestItemTimestampUsec: usec(r.newest) })),
      ],
    };
  });

  /** Shared listing used by stream/items/ids and stream/contents. */
  const listStream = (u: User, p: Record<string, unknown>, streamId?: string) => {
    const { stream, query } = streamFor(streamId ?? (p.s as string | undefined));
    const extra: string[] = [];
    if (query) extra.push(query);
    for (const xt of arr(p.xt)) {
      if (xt.endsWith("/read")) extra.push("is:unread");
      else if (xt.endsWith("/starred")) extra.push("-is:starred");
    }
    for (const it of arr(p.it)) {
      if (it.endsWith("/starred")) extra.push("is:starred");
      else if (it.endsWith("/read")) extra.push("is:read");
    }
    if (p.ot) extra.push(`after:${new Date(Number(p.ot) * 1000).toISOString()}`);
    if (p.nt) extra.push(`before:${new Date(Number(p.nt) * 1000).toISOString()}`);
    return app.items.list(u.id, {
      stream,
      query: extra.join(" "),
      limit: Math.min(Number(p.n ?? 20) || 20, 10000),
      cursor: p.c ? String(p.c) : undefined,
      order: p.r === "o" ? "oldest" : "newest",
    });
  };

  const toGReaderItems = (u: User, ids: number[]) => {
    if (!ids.length) return [];
    const rows = app.db.all<any>(
      `SELECT i.id, i.title, i.url, i.author, i.published_at, i.ingested_at, i.updated_at, i.enclosures, i.source_id,
              COALESCE(sub.title, NULLIF(s.title,''), s.url) source_title, s.site_url, sub.folder, ui.read, ui.starred,
              COALESCE(b.full_html, b.html, i.summary) html
       FROM user_items ui JOIN items i ON i.id = ui.item_id JOIN sources s ON s.id = i.source_id
       LEFT JOIN item_bodies b ON b.item_id = i.id
       LEFT JOIN subscriptions sub ON sub.user_id = ui.user_id AND sub.source_id = i.source_id
       WHERE ui.user_id=? AND ui.item_id IN (${ids.map(() => "?").join(",")})`,
      u.id,
      ...ids,
    );
    const tags = app.db.all<{ item_id: number; name: string }>(
      `SELECT it.item_id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.user_id=? AND it.item_id IN (${ids.map(() => "?").join(",")})`,
      u.id,
      ...ids,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((r) => {
        const categories = [READING_LIST, `user/${u.id}/state/com.google/reading-list`];
        if (r.read) categories.push(READ);
        if (r.starred) categories.push(STARRED);
        if (r.folder) categories.push(`${LABEL}${r.folder}`);
        for (const t of tags.filter((t) => t.item_id === r.id)) categories.push(`${LABEL}${t.name}`);
        const html = r.html && app.proxy.enabledFor(u.id) ? r.html : r.html;
        return {
          id: itemIdLong(r.id),
          crawlTimeMsec: String(r.ingested_at),
          timestampUsec: String(r.published_at * 1000),
          published: Math.floor(r.published_at / 1000),
          updated: Math.floor((r.updated_at ?? r.published_at) / 1000),
          title: r.title,
          canonical: r.url ? [{ href: r.url }] : [],
          alternate: r.url ? [{ href: r.url, type: "text/html" }] : [],
          summary: { direction: "ltr", content: html ?? "" },
          author: r.author ?? "",
          categories,
          origin: { streamId: `feed/${r.source_id}`, title: r.source_title, htmlUrl: r.site_url ?? "" },
          enclosure: JSON.parse(r.enclosures ?? "[]").map((e: any) => ({ href: e.url, type: e.type, length: e.length ? String(e.length) : undefined })),
        };
      });
  };

  server.get(`${G}/stream/items/ids`, async (req) => {
    const u = auth(req);
    const p = params(req);
    const r = listStream(u, p);
    return { itemRefs: r.items.map((i) => ({ id: String(i.id), directStreamIds: [], timestampUsec: String(i.publishedAt * 1000) })), continuation: r.cursor };
  });

  const contentsHandler = async (req: FastifyRequest) => {
    const u = auth(req);
    const ids = arr(params(req).i)
      .map(parseItemId)
      .filter((x): x is number => x !== undefined);
    return { id: READING_LIST, updated: Math.floor(now() / 1000), items: toGReaderItems(u, ids) };
  };
  server.post(`${G}/stream/items/contents`, contentsHandler);
  server.get(`${G}/stream/items/contents`, contentsHandler);

  server.get(`${G}/stream/contents/*`, async (req) => {
    const u = auth(req);
    const streamId = decodeURIComponent((req.params as any)["*"] ?? "") || READING_LIST;
    const r = listStream(u, params(req), streamId);
    return { id: streamId, updated: Math.floor(now() / 1000), items: toGReaderItems(u, r.items.map((i) => i.id)), continuation: r.cursor };
  });
  server.get(`${G}/stream/contents`, async (req) => {
    const u = auth(req);
    const r = listStream(u, params(req));
    return { id: READING_LIST, updated: Math.floor(now() / 1000), items: toGReaderItems(u, r.items.map((i) => i.id)), continuation: r.cursor };
  });

  server.post(`${G}/edit-tag`, async (req, reply: FastifyReply) => {
    const u = auth(req);
    const p = params(req);
    const ids = arr(p.i)
      .map(parseItemId)
      .filter((x): x is number => x !== undefined);
    for (const a of arr(p.a)) {
      if (a.endsWith("/state/com.google/read")) app.items.setState(u.id, ids, { read: true });
      else if (a.endsWith("/state/com.google/starred")) app.items.setState(u.id, ids, { starred: true });
      else if (a.includes("/label/")) for (const id of ids) app.items.tag(u.id, id, a.split("/label/")[1]);
    }
    for (const r of arr(p.r)) {
      if (r.endsWith("/state/com.google/read")) app.items.setState(u.id, ids, { read: false });
      else if (r.endsWith("/state/com.google/starred")) app.items.setState(u.id, ids, { starred: false });
      else if (r.includes("/label/")) for (const id of ids) app.items.tag(u.id, id, r.split("/label/")[1], false);
    }
    reply.type("text/plain").send("OK");
  });

  server.post(`${G}/mark-all-as-read`, async (req, reply) => {
    const u = auth(req);
    const p = params(req);
    const { stream, query } = streamFor(p.s as string);
    const ts = p.ts ? Math.floor(Number(p.ts) / 1000) : undefined; // usec → ms
    app.items.markAllRead(u.id, stream, query, ts);
    reply.type("text/plain").send("OK");
  });

  server.post(`${G}/rename-tag`, async (req, reply) => {
    const u = auth(req);
    const p = params(req);
    const from = String(p.s ?? "").split("/label/")[1];
    const to = String(p.dest ?? "").split("/label/")[1];
    if (from && to) {
      app.db.run("UPDATE subscriptions SET folder=? WHERE user_id=? AND folder=?", to, u.id, from);
      app.db.run("UPDATE OR IGNORE tags SET name=? WHERE user_id=? AND name=?", to, u.id, from);
    }
    reply.type("text/plain").send("OK");
  });

  server.post(`${G}/disable-tag`, async (req, reply) => {
    const u = auth(req);
    const name = String(params(req).s ?? "").split("/label/")[1];
    if (name) {
      app.db.run("UPDATE subscriptions SET folder=NULL WHERE user_id=? AND folder=?", u.id, name);
      app.db.run("DELETE FROM tags WHERE user_id=? AND name=?", u.id, name);
    }
    reply.type("text/plain").send("OK");
  });
}
