import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { App } from "../app.js";
import { now, parseJson } from "../db/db.js";
import type { SourceRow } from "../core/types.js";
import { parseQuery } from "../query/ast.js";
import { attachment, collectItems, exportEverything, exportRules, exportSubscriptions, importRules, itemsByIds, renderItems, withContent, type ExportFile, type ExportItem, type ItemContent } from "../delivery/export.js";
import { rewriteMediaUrls } from "../normalize/sanitize.js";
import { validateActions, type RuleRow } from "../rules/engine.js";
import { exportOpml, importOpml } from "../delivery/opml.js";
import { browserAvailable } from "../ingest/browser.js";
import { HttpError, SESSION_COOKIE, requireAdmin, requireUser } from "./server.js";

const id = z.coerce.number().int().positive();
const P = z.object({ id });

const sourceOption = z.object({
  kind: z.enum(["feed", "webpage", "bluesky"]),
  url: z.string().url(),
  title: z.string().max(300).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  folder: z.string().max(100).optional(),
  options: z
    .object({ fullText: z.boolean().optional(), dedup: z.enum(["off", "exact", "near"]).optional(), notify: z.boolean().optional() })
    .optional(),
});

// No defaults here: zod applies defaults even inside .partial(), which would reset
// unspecified fields on PATCH.
const ruleFields = {
  name: z.string().min(1).max(200),
  kind: z.enum(["filter", "monitor"]),
  query: z.string().min(1).max(4000),
  scope: z.enum(["subscriptions", "public"]),
  actions: z.array(z.record(z.string(), z.unknown())),
  enabled: z.boolean(),
};
const ruleUpdate = z.object(ruleFields).partial();

const ruleBody = z.object({
  name: z.string().min(1).max(200),
  kind: z.enum(["filter", "monitor"]).default("filter"),
  query: z.string().min(1).max(4000),
  scope: z.enum(["subscriptions", "public"]).default("subscriptions"),
  actions: z.array(z.record(z.string(), z.unknown())).default([]),
  enabled: z.boolean().default(true),
  applyToExisting: z.boolean().optional(),
});

function subscriptionView(app: App, userId: number) {
  const counts = app.items.counts(userId).sources as Record<string, number>;
  return app.db
    .all<SourceRow & { sub_id: number; sub_title: string | null; folder: string | null; options: string; sub_created: number }>(
      `SELECT s.*, sub.id sub_id, sub.title sub_title, sub.folder, sub.options, sub.created_at sub_created
       FROM subscriptions sub JOIN sources s ON s.id = sub.source_id WHERE sub.user_id=? ORDER BY LOWER(COALESCE(sub.folder,'')), LOWER(COALESCE(sub.title, s.title))`,
      userId,
    )
    .map((r) => ({
      id: r.sub_id,
      sourceId: r.id,
      kind: r.kind,
      title: r.sub_title ?? (r.title || r.url),
      sourceTitle: r.title,
      url: r.url,
      siteUrl: r.site_url,
      iconUrl: r.icon_url ? app.proxy.url(r.icon_url) : null,
      folder: r.folder,
      options: parseJson(r.options, {}),
      config: parseJson(r.config, {}),
      unread: counts[r.id] ?? 0,
      private: r.owner_user_id !== null,
      pushUrl: r.push_token ? `${app.cfg.publicUrl}/push/${r.push_token}` : undefined,
      health: {
        status: r.status,
        tier: r.tier,
        intervalS: r.fetch_interval_s,
        lastFetchAt: r.last_fetch_at,
        lastSuccessAt: r.last_success_at,
        nextFetchAt: r.next_fetch_at < 8e15 ? r.next_fetch_at : null,
        errorCount: r.error_count,
        lastError: r.last_error,
        lastStatus: r.last_status,
        websub: r.websub_state,
      },
    }));
}

function ruleView(r: RuleRow) {
  return { ...r, enabled: !!r.enabled, actions: parseJson(r.actions, []) };
}

export async function registerApiRoutes(server: FastifyInstance, app: App): Promise<void> {
  // ─── auth ────────────────────────────────────────────────────────────────
  const setSession = (reply: any, token: string) =>
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: app.cfg.publicUrl.startsWith("https:"),
      path: "/",
      maxAge: 30 * 86400,
    });

  server.post("/api/auth/register", async (req, reply) => {
    const body = z.object({ email: z.string().email(), password: z.string().min(8).max(200) }).parse(req.body);
    if (app.cfg.registration === "closed" && app.users.count() > 0) throw new HttpError(403, "registration is closed");
    const user = app.users.create(body.email, body.password);
    app.users.audit(user.id, "register", undefined, req.ip);
    setSession(reply, app.users.createSession(user.id, req.headers["user-agent"]));
    return { id: user.id, email: user.email };
  });

  server.post("/api/auth/login", async (req, reply) => {
    const body = z.object({ email: z.string(), password: z.string() }).parse(req.body);
    const user = app.users.authenticate(body.email, body.password);
    if (!user) {
      app.users.audit(null, "login.failed", { email: body.email.slice(0, 100) }, req.ip);
      throw new HttpError(401, "invalid email or password");
    }
    app.users.audit(user.id, "login", undefined, req.ip);
    setSession(reply, app.users.createSession(user.id, req.headers["user-agent"]));
    return { id: user.id, email: user.email };
  });

  server.post("/api/auth/logout", async (req, reply) => {
    const sid = req.cookies?.[SESSION_COOKIE];
    if (sid) app.users.deleteSession(sid);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  server.get("/api/auth/status", async (req) => ({
    authenticated: !!req.user,
    registration: app.cfg.registration === "open" || app.users.count() === 0,
  }));

  // ─── me ──────────────────────────────────────────────────────────────────
  server.get("/api/me", async (req, reply) => {
    const u = requireUser(req, reply);
    return {
      id: u.id,
      email: u.email,
      isAdmin: !!u.is_admin,
      timezone: u.timezone,
      settings: app.users.settings(u),
      inboundAddress: app.email.addressFor(u.inbound_token),
      aiUsage: app.ai.usageThisMonth(u.id),
      features: {
        browserRendering: app.cfg.browser.enabled && browserAvailable(),
        websub: app.cfg.publicUrlConfigured,
        mediaProxy: app.cfg.mediaProxy.mode,
        ai: {
          providers: app.cfg.ai.providers.map((p) => ({ id: p.id, name: p.name, api: p.api, model: p.model })),
          transcription: !!app.cfg.ai.transcription,
        },
        bridges: { rsshub: !!app.cfg.bridges.rsshub, rssBridge: !!app.cfg.bridges.rssBridge },
      },
    };
  });

  server.patch("/api/me/settings", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z
      .object({
        dedup: z.enum(["off", "exact", "near"]).optional(),
        aiChain: z.array(z.string().max(40)).max(10).optional(),
        aiLocalOnly: z.boolean().optional(),
        targetLang: z.string().regex(/^[a-z]{2,3}$/).optional(),
        mediaProxy: z.boolean().optional(),
        markReadOnScroll: z.boolean().optional(),
        theme: z.enum(["system", "light", "dark"]).optional(),
        timezone: z.string().max(60).optional(),
      })
      .parse(req.body);
    if (body.timezone) new Intl.DateTimeFormat("en", { timeZone: body.timezone });
    return app.users.updateSettings(u.id, body);
  });

  server.post("/api/me/password", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ current: z.string(), password: z.string().min(8).max(200) }).parse(req.body);
    if (!app.users.authenticate(u.email, body.current)) throw new HttpError(403, "current password is wrong");
    app.users.changePassword(u.id, body.password);
    app.users.audit(u.id, "password.change", undefined, req.ip);
    setSession(reply, app.users.createSession(u.id, req.headers["user-agent"]));
    return { ok: true };
  });

  server.get("/api/me/export", async (req, reply) => {
    const u = requireUser(req, reply);
    app.users.audit(u.id, "export", undefined, req.ip);
    reply.header("content-disposition", `attachment; filename="rsslistener-export-${new Date().toISOString().slice(0, 10)}.json"`);
    return app.compliance.exportUser(u.id);
  });

  server.delete("/api/me", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ password: z.string() }).parse(req.body);
    if (!app.users.authenticate(u.email, body.password)) throw new HttpError(403, "password is wrong");
    app.compliance.deleteUser(u.id);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { deleted: true };
  });

  server.get("/api/tokens", async (req, reply) => app.users.listApiTokens(requireUser(req, reply).id));
  server.post("/api/tokens", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ name: z.string().min(1).max(100) }).parse(req.body);
    app.users.audit(u.id, "token.create", { name: body.name }, req.ip);
    return app.users.createApiToken(u.id, body.name);
  });
  server.delete("/api/tokens/:id", async (req, reply) => {
    app.users.deleteApiToken(requireUser(req, reply).id, P.parse(req.params).id);
    return { ok: true };
  });

  // ─── sources & subscriptions ─────────────────────────────────────────────
  server.post("/api/discover", async (req, reply) => {
    requireUser(req, reply);
    const body = z.object({ url: z.string().min(3).max(2000) }).parse(req.body);
    return { options: await app.sources.discover(body.url) };
  });

  server.get("/api/subscriptions", async (req, reply) => subscriptionView(app, requireUser(req, reply).id));

  server.post("/api/subscriptions", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = sourceOption.parse(req.body);
    if (body.kind === "webpage") {
      const mode = (body.config as any)?.mode;
      if (mode && !["auto", "selectors", "change"].includes(mode)) throw new HttpError(400, "invalid webpage mode");
    }
    const r = app.sources.subscribe(u.id, body, { folder: body.folder, title: body.title, options: body.options });
    return { id: r.subscriptionId, sourceId: r.source.id };
  });

  server.post("/api/subscriptions/push", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ title: z.string().min(1).max(200), folder: z.string().max(100).optional() }).parse(req.body);
    const src = app.sources.privateSource(u.id, "push", body.title, body.title, body.folder ?? "Push");
    return { sourceId: src.id, pushUrl: `${app.cfg.publicUrl}/push/${src.push_token}` };
  });

  server.patch("/api/subscriptions/:id", async (req, reply) => {
    const u = requireUser(req, reply);
    const { id: subId } = P.parse(req.params);
    const body = z
      .object({
        title: z.string().max(300).nullable().optional(),
        folder: z.string().max(100).nullable().optional(),
        options: z.record(z.string(), z.unknown()).optional(),
        config: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(req.body);
    const sub = app.db.get<{ source_id: number; options: string }>("SELECT source_id, options FROM subscriptions WHERE id=? AND user_id=?", subId, u.id);
    if (!sub) throw new HttpError(404, "subscription not found");
    if (body.title !== undefined) app.db.run("UPDATE subscriptions SET title=? WHERE id=?", body.title || null, subId);
    if (body.folder !== undefined) app.db.run("UPDATE subscriptions SET folder=? WHERE id=?", body.folder || null, subId);
    if (body.options) app.db.run("UPDATE subscriptions SET options=? WHERE id=?", JSON.stringify({ ...parseJson(sub.options, {}), ...body.options }), subId);
    if (body.config) {
      // Changing adapter config of a shared source is only allowed when you are its sole subscriber.
      const n = app.db.get<{ n: number }>("SELECT COUNT(*) n FROM subscriptions WHERE source_id=?", sub.source_id)!.n;
      if (n > 1) throw new HttpError(409, "source is shared with other users; subscribe again with the new configuration");
      app.db.run("UPDATE sources SET config=?, state='{}', etag=NULL, last_modified=NULL WHERE id=?", JSON.stringify(body.config), sub.source_id);
      app.sources.refresh(sub.source_id, 8);
    }
    return { ok: true };
  });

  server.delete("/api/subscriptions/:id", async (req, reply) => {
    app.sources.unsubscribe(requireUser(req, reply).id, P.parse(req.params).id);
    return { ok: true };
  });

  server.post("/api/subscriptions/:id/refresh", async (req, reply) => {
    const u = requireUser(req, reply);
    const sub = app.db.get<{ source_id: number }>("SELECT source_id FROM subscriptions WHERE id=? AND user_id=?", P.parse(req.params).id, u.id);
    if (!sub) throw new HttpError(404, "subscription not found");
    app.db.run("UPDATE sources SET status='active', error_count=0 WHERE id=? AND status='error'", sub.source_id);
    app.sources.refresh(sub.source_id, 9);
    return { queued: true };
  });

  server.get("/api/folders", async (req, reply) => {
    const u = requireUser(req, reply);
    return app.db.all<{ folder: string }>("SELECT DISTINCT folder FROM subscriptions WHERE user_id=? AND folder IS NOT NULL ORDER BY LOWER(folder)", u.id).map((r) => r.folder);
  });

  server.post("/api/folders/rename", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ from: z.string(), to: z.string().max(100) }).parse(req.body);
    app.db.run("UPDATE subscriptions SET folder=? WHERE user_id=? AND folder=?", body.to || null, u.id, body.from);
    return { ok: true };
  });

  // ─── items ───────────────────────────────────────────────────────────────
  server.get("/api/items", async (req, reply) => {
    const u = requireUser(req, reply);
    const q = z
      .object({
        stream: z.string().max(300).optional(),
        q: z.string().max(4000).optional(),
        unread: z.enum(["0", "1", "true", "false"]).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
        cursor: z.string().max(100).optional(),
        order: z.enum(["newest", "oldest"]).optional(),
        hidden: z.enum(["0", "1"]).optional(),
      })
      .parse(req.query);
    return app.items.list(u.id, {
      stream: q.stream,
      query: q.q,
      unreadOnly: q.unread === "1" || q.unread === "true",
      limit: q.limit,
      cursor: q.cursor,
      order: q.order,
      includeHidden: q.hidden === "1",
    });
  });

  server.get("/api/items/:id", async (req, reply) => {
    const u = requireUser(req, reply);
    const item = app.items.get(u.id, P.parse(req.params).id);
    if (!item) throw new HttpError(404, "item not found");
    return { ...item, enrichments: item.enrichments.map((e) => ({ ...e, providerName: app.ai.providerName(u.id, e.provider) })) };
  });

  server.post("/api/items/state", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z
      .object({ ids: z.array(id).min(1).max(1000), read: z.boolean().optional(), starred: z.boolean().optional(), hidden: z.boolean().optional() })
      .parse(req.body);
    return { changed: app.items.setState(u.id, body.ids, body) };
  });

  server.post("/api/items/mark-all-read", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ stream: z.string().optional(), q: z.string().optional(), olderThan: z.number().optional() }).parse(req.body ?? {});
    return { changed: app.items.markAllRead(u.id, body.stream, body.q, body.olderThan) };
  });

  server.post("/api/items/:id/tags", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ tag: z.string().min(1).max(64), add: z.boolean().default(true) }).parse(req.body);
    app.items.tag(u.id, P.parse(req.params).id, body.tag, body.add);
    return { ok: true };
  });

  server.post("/api/items/:id/fulltext", async (req, reply) => {
    const u = requireUser(req, reply);
    const itemId = P.parse(req.params).id;
    if (!app.items.get(u.id, itemId)) throw new HttpError(404, "item not found");
    const ok = await app.sources.fullText(itemId);
    return { ok, item: app.items.get(u.id, itemId) };
  });

  server.post("/api/items/:id/ai", async (req, reply) => {
    const u = requireUser(req, reply);
    const itemId = P.parse(req.params).id;
    const body = z.object({ task: z.string().regex(/^(summary|transcript|translate:[a-z]{2,3})$/), force: z.boolean().optional() }).parse(req.body);
    if (!app.items.get(u.id, itemId)) throw new HttpError(404, "item not found");
    const r = await app.ai.run(u.id, body.task as any, itemId, { force: body.force });
    return { ...r, providerName: app.ai.providerName(u.id, r.provider) };
  });

  server.post("/api/streams/briefing", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ stream: z.string().optional(), q: z.string().optional(), limit: z.number().int().min(1).max(40).default(20) }).parse(req.body ?? {});
    const { items } = app.items.list(u.id, { stream: body.stream, query: body.q, limit: body.limit, unreadOnly: true });
    if (!items.length) return { content: "Nothing unread here.", items: [] };
    const r = await app.ai.digest(u.id, items.map((i) => i.id));
    return { ...r, items: items.map((i) => ({ id: i.id, title: i.title })) };
  });

  server.get("/api/counts", async (req, reply) => app.items.counts(requireUser(req, reply).id));

  server.get("/api/tags", async (req, reply) => {
    const u = requireUser(req, reply);
    return app.db.all("SELECT t.name, COUNT(it.item_id) items FROM tags t LEFT JOIN item_tags it ON it.tag_id=t.id WHERE t.user_id=? GROUP BY t.id ORDER BY t.name", u.id);
  });
  server.delete("/api/tags/:name", async (req, reply) => {
    const u = requireUser(req, reply);
    app.db.run("DELETE FROM tags WHERE user_id=? AND name=?", u.id, (req.params as any).name);
    return { ok: true };
  });

  // ─── rules & monitors ────────────────────────────────────────────────────
  server.get("/api/rules", async (req, reply) => {
    const u = requireUser(req, reply);
    return app.db.all<RuleRow>("SELECT * FROM rules WHERE user_id=? ORDER BY kind, id", u.id).map(ruleView);
  });

  server.post("/api/rules/preview", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ query: z.string().min(1).max(4000), days: z.number().int().min(1).max(90).default(14) }).parse(req.body);
    const ast = parseQuery(body.query);
    const q = `(${body.query}) newer:${body.days}d`;
    const { items } = app.items.list(u.id, { query: q, limit: 20, includeHidden: false });
    return { ast, count: app.items.count(u.id, undefined, q), sample: items };
  });

  server.post("/api/rules", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = ruleBody.parse(req.body);
    parseQuery(body.query);
    const actions = validateActions(body.actions);
    const t = now();
    const r = app.db.run(
      "INSERT INTO rules(user_id, name, kind, query, scope, actions, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      u.id,
      body.name,
      body.kind,
      body.query,
      body.kind === "monitor" ? body.scope : "subscriptions",
      JSON.stringify(actions),
      body.enabled,
      t,
      t,
    );
    app.rules.invalidate();
    let applied = 0;
    if (body.applyToExisting) applied = applyRuleToExisting(app, u.id, r.lastInsertRowid);
    return { ...ruleView(app.db.get<RuleRow>("SELECT * FROM rules WHERE id=?", r.lastInsertRowid)!), applied };
  });

  server.patch("/api/rules/:id", async (req, reply) => {
    const u = requireUser(req, reply);
    const ruleId = P.parse(req.params).id;
    const body = ruleUpdate.parse(req.body);
    const existing = app.db.get<RuleRow>("SELECT * FROM rules WHERE id=? AND user_id=?", ruleId, u.id);
    if (!existing) throw new HttpError(404, "rule not found");
    if (body.query) parseQuery(body.query);
    const actions = body.actions ? JSON.stringify(validateActions(body.actions)) : existing.actions;
    app.db.run(
      "UPDATE rules SET name=?, kind=?, query=?, scope=?, actions=?, enabled=?, updated_at=? WHERE id=?",
      body.name ?? existing.name,
      body.kind ?? existing.kind,
      body.query ?? existing.query,
      body.scope ?? existing.scope,
      actions,
      body.enabled ?? !!existing.enabled,
      now(),
      ruleId,
    );
    app.rules.invalidate();
    return ruleView(app.db.get<RuleRow>("SELECT * FROM rules WHERE id=?", ruleId)!);
  });

  server.post("/api/rules/:id/apply", async (req, reply) => {
    const u = requireUser(req, reply);
    return { applied: applyRuleToExisting(app, u.id, P.parse(req.params).id) };
  });

  server.delete("/api/rules/:id", async (req, reply) => {
    const u = requireUser(req, reply);
    app.db.run("DELETE FROM rules WHERE id=? AND user_id=?", P.parse(req.params).id, u.id);
    app.rules.invalidate();
    return { ok: true };
  });

  // ─── outputs, webhooks, digests ──────────────────────────────────────────
  server.get("/api/outputs", async (req, reply) => app.outputs.list(requireUser(req, reply).id));
  server.post("/api/outputs", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z
      .object({ name: z.string().min(1).max(200), stream: z.string().max(300).optional(), query: z.string().max(4000).optional(), mode: z.enum(["excerpt", "full"]).optional(), limit: z.number().int().optional() })
      .parse(req.body);
    const o = app.outputs.create(u.id, body);
    return { ...o, urls: { rss: app.outputs.url(o.token, "rss"), atom: app.outputs.url(o.token, "atom"), json: app.outputs.url(o.token, "json") } };
  });
  server.delete("/api/outputs/:id", async (req, reply) => {
    app.outputs.remove(requireUser(req, reply).id, P.parse(req.params).id);
    return { ok: true };
  });

  server.get("/api/webhooks", async (req, reply) => app.webhooks.list(requireUser(req, reply).id));
  server.post("/api/webhooks", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ name: z.string().max(100).default(""), url: z.string().url(), events: z.array(z.string()).optional() }).parse(req.body);
    return app.webhooks.create(u.id, body);
  });
  server.patch("/api/webhooks/:id", async (req, reply) => {
    const u = requireUser(req, reply);
    app.webhooks.update(u.id, P.parse(req.params).id, z.object({ enabled: z.boolean().optional(), events: z.array(z.string()).optional(), name: z.string().optional() }).parse(req.body));
    return { ok: true };
  });
  server.delete("/api/webhooks/:id", async (req, reply) => {
    app.webhooks.remove(requireUser(req, reply).id, P.parse(req.params).id);
    return { ok: true };
  });
  server.post("/api/webhooks/:id/test", async (req, reply) => {
    const u = requireUser(req, reply);
    return { queued: app.webhooks.emit(u.id, "webhook.test", { message: "Hello from RSSListener" }, P.parse(req.params).id) };
  });
  server.get("/api/webhooks/:id/deliveries", async (req, reply) => app.webhooks.deliveries(requireUser(req, reply).id, P.parse(req.params).id));

  server.get("/api/digests", async (req, reply) => app.digests.list(requireUser(req, reply).id));
  server.post("/api/digests", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z
      .object({
        name: z.string().min(1).max(200),
        cron: z.string().min(9).max(100),
        timezone: z.string().optional(),
        stream: z.string().optional(),
        query: z.string().optional(),
        email: z.string().email().optional(),
        ai: z.boolean().optional(),
        maxItems: z.number().int().optional(),
      })
      .parse(req.body);
    return app.digests.create(u.id, body);
  });
  server.post("/api/digests/:id/send", async (req, reply) => {
    const u = requireUser(req, reply);
    const d = app.db.get("SELECT id FROM digests WHERE id=? AND user_id=?", P.parse(req.params).id, u.id);
    if (!d) throw new HttpError(404, "digest not found");
    await app.digests.send(P.parse(req.params).id);
    return { sent: true };
  });
  server.delete("/api/digests/:id", async (req, reply) => {
    app.digests.remove(requireUser(req, reply).id, P.parse(req.params).id);
    return { ok: true };
  });

  // ─── AI providers ────────────────────────────────────────────────────────
  server.get("/api/ai/credentials", async (req, reply) => app.ai.listCredentials(requireUser(req, reply).id));
  server.post("/api/ai/credentials", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z
      .object({
        provider: z.enum(["anthropic", "openai-compatible", "whisper"]),
        name: z.string().max(100).default(""),
        baseUrl: z.string().url().optional(),
        model: z.string().max(200).optional(),
        apiKey: z.string().max(500).optional(),
      })
      .parse(req.body);
    return { id: app.ai.addCredential(u.id, body) };
  });
  server.delete("/api/ai/credentials/:id", async (req, reply) => {
    app.ai.removeCredential(requireUser(req, reply).id, P.parse(req.params).id);
    return { ok: true };
  });
  server.get("/api/ai/providers", async (req, reply) => {
    const u = requireUser(req, reply);
    const view = (p: { id: string; name: string; local: boolean; userKey: boolean }) => ({ id: p.id, name: p.name, local: p.local, userKey: p.userKey });
    return { chain: app.ai.chain(u.id).map(view), available: app.ai.available(u.id).map(view) };
  });

  // ─── Web Push (PWA notifications) ───────────────────────────────────────
  server.get("/api/push/config", async (req, reply) => {
    requireUser(req, reply);
    return { publicKey: app.push.vapid().publicKey };
  });
  server.post("/api/push/subscriptions", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z
      .object({ endpoint: z.string().url().max(2000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) })
      .parse(req.body);
    try {
      app.push.subscribe(u.id, body, req.headers["user-agent"]);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    return { ok: true, devices: app.push.count(u.id) };
  });
  server.delete("/api/push/subscriptions", async (req, reply) => {
    const u = requireUser(req, reply);
    app.push.unsubscribe(u.id, z.object({ endpoint: z.string() }).parse(req.body).endpoint);
    return { ok: true };
  });
  server.post("/api/push/test", async (req, reply) => {
    const u = requireUser(req, reply);
    return app.push.notify(u.id, { title: "RSSListener", body: "Notifications are working.", url: "/", tag: "test" }, { rateLimit: false });
  });

  // ─── uploads, save, OPML ─────────────────────────────────────────────────
  server.post("/api/uploads", async (req, reply) => {
    const u = requireUser(req, reply);
    const results = [];
    const keep = (req.query as any)?.keep === "1";
    for await (const part of req.files()) {
      const data = await part.toBuffer();
      results.push({ filename: part.filename, ...(await app.uploads.handle(u.id, { filename: part.filename, mime: part.mimetype, data, keepOriginal: keep })) });
    }
    return { results };
  });

  server.post("/api/save", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = z.object({ url: z.string().url() }).parse(req.body);
    return { itemId: await app.uploads.saveUrl(u.id, body.url) };
  });

  // ─── Exports ─────────────────────────────────────────────────────────────
  const sendFile = (reply: FastifyReply, f: ExportFile) => reply.header("content-disposition", attachment(f.filename)).header("cache-control", "no-store").type(f.contentType).send(f.body);
  /** Show an export as a printable page in the browser (for "Save as PDF"). Media goes through the privacy proxy. */
  const viewFile = (reply: FastifyReply, userId: number, title: string, items: ExportItem[], content: ItemContent) => {
    if (app.proxy.enabledFor(userId)) for (const i of items) if (i.html) i.html = rewriteMediaUrls(i.html, (url) => app.proxy.url(url));
    const f = renderItems(app, userId, title, items, "html", content, { view: true });
    return reply
      .header("content-disposition", "inline")
      .header("cache-control", "no-store")
      .header("content-security-policy", "default-src 'none'; img-src * data:; media-src *; style-src 'unsafe-inline'; frame-ancestors 'self'")
      .type(f.contentType)
      .send(f.body);
  };
  server.get("/api/export/items", async (req, reply) => {
    const u = requireUser(req, reply);
    const q = z
      .object({
        stream: z.string().max(300).optional(),
        q: z.string().max(4000).optional(),
        format: z.enum(["html", "md", "csv", "json"]).default("html"),
        content: z.enum(["full", "summary", "titles"]).default("summary"),
        limit: z.coerce.number().int().min(1).max(5000).default(500),
        unread: z.enum(["0", "1"]).optional(),
        title: z.string().max(120).optional(),
        view: z.enum(["0", "1"]).optional(),
      })
      .parse(req.query);
    const items = withContent(app, u.id, collectItems(app, u.id, { stream: q.stream, query: q.q, limit: q.limit, unreadOnly: q.unread === "1" }), q.content);
    app.users.audit(u.id, "export.items", { stream: q.stream, format: q.format, count: items.length }, req.ip);
    if (q.view === "1" && q.format === "html") return viewFile(reply, u.id, q.title?.trim() || "RSSListener export", items, q.content);
    return sendFile(reply, renderItems(app, u.id, q.title?.trim() || "RSSListener export", items, q.format, q.content));
  });
  server.get("/api/export/items/:id", async (req, reply) => {
    const u = requireUser(req, reply);
    const { format, view } = z.object({ format: z.enum(["html", "md", "json"]).default("md"), view: z.enum(["0", "1"]).optional() }).parse(req.query);
    const items = withContent(app, u.id, itemsByIds(app, u.id, [P.parse(req.params).id]), "full");
    if (!items.length) throw new HttpError(404, "item not found");
    if (view === "1" && format === "html") return viewFile(reply, u.id, items[0].title, items, "full");
    return sendFile(reply, renderItems(app, u.id, items[0].title, items, format, "full"));
  });
  server.get("/api/export/subscriptions", async (req, reply) => {
    const u = requireUser(req, reply);
    const q = z.object({ format: z.enum(["opml", "csv"]).default("opml"), folder: z.string().max(200).optional() }).parse(req.query);
    return sendFile(reply, exportSubscriptions(app, u.id, q.format, q.folder || undefined));
  });
  server.get("/api/export/rules", async (req, reply) => {
    const u = requireUser(req, reply);
    const body = JSON.stringify(exportRules(app, u.id), null, 2);
    return sendFile(reply, { filename: `rsslistener-rules-${new Date().toISOString().slice(0, 10)}.json`, contentType: "application/json; charset=utf-8", body: Buffer.from(body) });
  });
  server.post("/api/import/rules", async (req, reply) => {
    const u = requireUser(req, reply);
    let data: unknown = req.body;
    if (req.isMultipart()) {
      const file = await req.file();
      if (!file) throw new HttpError(400, "no file");
      try {
        data = JSON.parse((await file.toBuffer()).toString("utf8"));
      } catch {
        throw new HttpError(400, "This file is not a rules file from RSSListener.");
      }
    }
    try {
      return importRules(app, u.id, data);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  });
  server.get("/api/export/all", async (req, reply) => {
    const u = requireUser(req, reply);
    app.users.audit(u.id, "export", { format: "zip" }, req.ip);
    return sendFile(reply, exportEverything(app, u.id));
  });

  server.get("/api/opml/export", async (req, reply) => {
    const u = requireUser(req, reply);
    reply.header("content-disposition", 'attachment; filename="rsslistener-subscriptions.opml"').type("text/x-opml; charset=utf-8");
    return exportOpml(app, u.id);
  });
  server.post("/api/opml/import", async (req, reply) => {
    const u = requireUser(req, reply);
    let text: string;
    if (req.isMultipart()) {
      const f = await req.file();
      text = f ? (await f.toBuffer()).toString("utf8") : "";
    } else text = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String((req.body as any)?.opml ?? "");
    return importOpml(app, u.id, text);
  });

  // ─── admin ───────────────────────────────────────────────────────────────
  server.get("/api/admin/stats", async (req, reply) => {
    requireAdmin(req, reply);
    return {
      users: app.users.count(),
      sources: app.db.all("SELECT kind, status, COUNT(*) n FROM sources GROUP BY kind, status"),
      tiers: app.db.all("SELECT tier, COUNT(*) n FROM sources WHERE status='active' GROUP BY tier"),
      items: app.db.get("SELECT COUNT(*) n, MAX(ingested_at) latest FROM items"),
      queue: app.queue.depth(),
      deadLetters: app.queue.deadLetters(20),
      rules: app.rules.stats(),
    };
  });
  server.get("/api/admin/sources", async (req, reply) => {
    requireAdmin(req, reply);
    const status = (req.query as any)?.status ?? "error";
    return app.db.all(
      "SELECT id, kind, url, title, status, error_count, last_error, last_status, last_fetch_at, tier, fetch_interval_s FROM sources WHERE status=? ORDER BY last_fetch_at DESC LIMIT 200",
      status,
    );
  });
  server.post("/api/admin/jobs/:id/retry", async (req, reply) => {
    requireAdmin(req, reply);
    return { ok: app.queue.retryDead(P.parse(req.params).id) };
  });
  server.get("/api/admin/blocklist", async (req, reply) => {
    requireAdmin(req, reply);
    return app.db.all("SELECT * FROM blocklist ORDER BY id DESC");
  });
  server.post("/api/admin/blocklist", async (req, reply) => {
    requireAdmin(req, reply);
    const body = z.object({ pattern: z.string().min(3).max(300), reason: z.string().max(500).optional() }).parse(req.body);
    return app.compliance.block(body.pattern, body.reason);
  });
  server.delete("/api/admin/blocklist/:id", async (req, reply) => {
    requireAdmin(req, reply);
    app.db.run("DELETE FROM blocklist WHERE id=?", P.parse(req.params).id);
    app.pipeline.invalidateBlocklist();
    return { ok: true };
  });
  server.post("/api/admin/retention", async (req, reply) => {
    requireAdmin(req, reply);
    return app.compliance.retention();
  });
}

/** Retroactively apply a rule's state actions (tag/star/read/hide) to matching existing items. */
export function applyRuleToExisting(app: App, userId: number, ruleId: number): number {
  const rule = app.db.get<RuleRow>("SELECT * FROM rules WHERE id=? AND user_id=?", ruleId, userId);
  if (!rule) throw new HttpError(404, "rule not found");
  const actions = parseJson<any[]>(rule.actions, []);
  let n = 0;
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const r = app.items.list(userId, { query: rule.query, limit: 500, cursor });
    for (const it of r.items) {
      for (const a of actions) {
        if (a.type === "tag") app.items.tag(userId, it.id, a.tag);
        else if (a.type === "star") app.items.setState(userId, [it.id], { starred: true });
        else if (a.type === "read") app.items.setState(userId, [it.id], { read: true });
        else if (a.type === "hide") app.items.setState(userId, [it.id], { hidden: true });
      }
      app.db.run("INSERT OR IGNORE INTO rule_fires(rule_id, cluster_id, item_id, fired_at) VALUES (?,?,?,?)", ruleId, it.clusterId ?? it.id, it.id, now());
      n++;
    }
    if (!r.cursor) break;
    cursor = r.cursor;
  }
  return n;
}
