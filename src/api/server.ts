import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import type { App } from "../app.js";
import type { User } from "../core/types.js";
import { registry, metrics } from "../metrics.js";
import { RuleValidationError } from "../rules/engine.js";
import { QueryError } from "../query/ast.js";
import { SsrfError, FetchError } from "../ingest/fetch.js";
import { NotAFeedError } from "../ingest/parsers/index.js";
import { registerApiRoutes } from "./routes.js";
import { registerGReader } from "./greader.js";
import { timingSafeEqualStr } from "../util/crypto.js";
import { log } from "../log.js";

declare module "fastify" {
  interface FastifyRequest {
    user?: User;
    authVia?: "cookie" | "token" | "greader";
  }
}

export const SESSION_COOKIE = "rsslistener_session";

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** Tiny fixed-window rate limiter keyed by IP + bucket. */
export class RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  check(key: string, limit: number, windowMs: number): boolean {
    const t = Date.now();
    const e = this.hits.get(key);
    if (!e || e.reset < t) {
      this.hits.set(key, { n: 1, reset: t + windowMs });
      if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (v.reset < t) this.hits.delete(k);
      return true;
    }
    e.n++;
    return e.n <= limit;
  }
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https: http:",
  "media-src 'self' https: http:",
  "frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://w.soundcloud.com https://bandcamp.com https://*.bandcamp.com https://open.spotify.com https://embed.podcasts.apple.com https://www.dailymotion.com https://archive.org https://player.twitch.tv https://embed.ted.com https://www.ted.com",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

export async function buildServer(app: App): Promise<FastifyInstance> {
  const server = Fastify({
    logger: false,
    trustProxy: process.env.TRUST_PROXY === "true",
    bodyLimit: 30 * 1024 * 1024,
  });
  await server.register(cookie);
  await server.register(formbody);
  await server.register(multipart, { limits: { fileSize: 50 * 1024 * 1024, files: 10 } });
  // Raw bodies for WebSub deliveries, push sources and inbound mail.
  server.addContentTypeParser(
    ["application/atom+xml", "application/rss+xml", "application/xml", "text/xml", "application/rdf+xml", "message/rfc822", "application/octet-stream", "text/plain"],
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );

  const limiter = new RateLimiter();

  server.addHook("onRequest", async (req, reply) => {
    (req as any)._t = process.hrtime.bigint();
    const ip = req.ip;
    const url = req.url;
    if (url.startsWith("/api/auth/") || url.startsWith("/accounts/ClientLogin")) {
      if (!limiter.check(`auth:${ip}`, 20, 60_000)) return reply.code(429).send({ error: "too many attempts, slow down" });
    } else if (url.startsWith("/api/") || url.startsWith("/reader/api/")) {
      if (!limiter.check(`api:${ip}`, 1200, 60_000)) return reply.code(429).send({ error: "rate limit exceeded" });
    }
  });

  server.addHook("onSend", async (req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()");
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", CSP);
    if (app.cfg.publicUrl.startsWith("https:")) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    const t = (req as any)._t as bigint | undefined;
    if (t) metrics.http.observe({ route: req.routeOptions?.url ?? "unmatched", method: req.method }, Number(process.hrtime.bigint() - t) / 1e9);
    return payload;
  });

  server.setErrorHandler((err: any, req, reply) => {
    let status = err.statusCode ?? 500;
    if (err instanceof QueryError || err instanceof RuleValidationError) status = 400;
    if (err instanceof SsrfError) status = 400;
    if (err instanceof FetchError || err instanceof NotAFeedError) status = 422;
    if (err?.name === "ZodError") {
      status = 400;
      return reply.code(status).send({ error: "invalid request", details: err.issues });
    }
    if (status >= 500) log.error({ err, url: req.url }, "request failed");
    const message = status >= 500 && !(err instanceof HttpError) ? "internal error" : err.message;
    reply.code(status).send({ error: message });
  });

  /** Resolve the user from session cookie, bearer token, or GReader auth header. */
  server.addHook("preHandler", async (req: FastifyRequest) => {
    const authz = req.headers.authorization ?? "";
    let m = authz.match(/^Bearer\s+(\S+)$/i);
    if (m) {
      req.user = app.users.userForApiToken(m[1]);
      req.authVia = "token";
      return;
    }
    m = authz.match(/^GoogleLogin\s+auth=(\S+)$/i);
    if (m) {
      req.user = app.users.userForApiToken(m[1]);
      req.authVia = "greader";
      return;
    }
    const sid = req.cookies?.[SESSION_COOKIE];
    if (sid) {
      req.user = app.users.userForSession(sid);
      req.authVia = "cookie";
    }
  });

  server.get("/healthz", async () => ({ ok: true }));
  server.get("/readyz", async (_req, reply) => {
    try {
      app.db.get("SELECT 1");
      return { ok: true, queue: app.queue.depth() };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });
  server.get("/metrics", async (req, reply) => {
    const token = process.env.METRICS_TOKEN;
    if (token && !timingSafeEqualStr(req.headers.authorization ?? "", `Bearer ${token}`)) return reply.code(401).send();
    reply.type("text/plain; version=0.0.4").send(registry.render());
  });

  // Media privacy proxy
  server.get<{ Params: { sig: string; enc: string } }>("/media/:sig/:enc", async (req, reply) => {
    const r = await app.proxy.handle(req.params.sig, req.params.enc, req.headers.range);
    reply.code(r.status);
    for (const [k, v] of Object.entries(r.headers)) reply.header(k, v);
    return reply.send(r.body ?? "");
  });

  // Output feeds
  server.get<{ Params: { file: string } }>("/out/:file", async (req, reply) => {
    const m = req.params.file.match(/^([A-Za-z0-9_-]+)\.(rss|atom|json|xml)$/);
    if (!m) return reply.code(404).send();
    const fmt = m[2] === "json" ? "json" : m[2] === "atom" ? "atom" : "rss";
    const out = app.outputs.render(m[1], fmt);
    if (!out) return reply.code(404).send();
    reply.header("cache-control", "public, max-age=300").type(out.contentType).send(out.body);
  });

  // WebSub callbacks
  server.get<{ Params: { id: string; token: string }; Querystring: Record<string, string> }>("/websub/callback/:id/:token", async (req, reply) => {
    const challenge = app.websub.verify(Number(req.params.id), req.params.token, req.query);
    if (challenge === null) return reply.code(404).send();
    reply.type("text/plain").send(challenge);
  });
  server.post<{ Params: { id: string; token: string } }>("/websub/callback/:id/:token", async (req, reply) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? ""));
    reply.code(app.websub.receive(Number(req.params.id), req.params.token, raw, req.headers)).send();
  });

  // Generic push endpoint for a private "push" source.
  server.post<{ Params: { token: string } }>("/push/:token", async (req, reply) => {
    const src = app.db.get<any>("SELECT * FROM sources WHERE push_token=? AND kind='push'", req.params.token);
    if (!src) return reply.code(404).send({ error: "unknown push endpoint" });
    const { parseFeed } = await import("../ingest/parsers/index.js");
    let entries;
    if (Buffer.isBuffer(req.body)) entries = parseFeed(req.body.toString("utf8"), src.url).entries;
    else {
      const b: any = req.body ?? {};
      const list = Array.isArray(b) ? b : Array.isArray(b.items) ? b.items : [b];
      if (b.version && String(b.version).includes("jsonfeed")) entries = parseFeed(JSON.stringify(b)).entries;
      else
        entries = list.map((x: any) => ({
          guid: x.id ?? x.guid ?? x.url,
          url: x.url ?? x.link,
          title: x.title,
          contentHtml: x.content_html ?? x.html,
          text: x.content_text ?? x.text ?? x.body,
          author: x.author,
          published: x.published ?? x.date ?? x.date_published,
          imageUrl: x.image,
          categories: x.tags,
        }));
    }
    const stats = app.pipeline.ingest(src, entries, { via: "push" });
    reply.code(202).send({ accepted: stats.new, updated: stats.updated, duplicates: stats.duplicates });
  });

  // Inbound email over HTTP (mail-provider webhook or MTA pipe), shared-secret protected.
  server.post("/api/inbound/email", async (req, reply) => {
    const secret = app.cfg.email.inboundHttpSecret;
    if (!secret || !timingSafeEqualStr(String(req.headers["x-inbound-secret"] ?? ""), secret)) return reply.code(401).send({ error: "unauthorized" });
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String((req.body as any)?.raw ?? ""), (req.body as any)?.encoding === "base64" ? "base64" : "utf8");
    const rcpt = String(req.headers["x-recipient"] ?? (req.body as any)?.recipient ?? "");
    const r = await app.email.receive(raw, rcpt ? rcpt.split(",") : []);
    reply.code(r.delivered ? 202 : 404).send(r);
  });

  // Web Share Target fallback. The service worker normally handles POST /share (it keeps shared
  // files); if it isn't active yet, keep the text fields and hand over to the app's /share page.
  server.post("/share", async (req, reply) => {
    const fields: Record<string, string> = {};
    if (req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === "field" && ["title", "text", "url"].includes(part.fieldname)) fields[part.fieldname] = String(part.value).slice(0, 4000);
        else if (part.type === "file") part.file.resume();
      }
    } else {
      const b = (req.body ?? {}) as Record<string, unknown>;
      for (const k of ["title", "text", "url"]) if (typeof b[k] === "string") fields[k] = (b[k] as string).slice(0, 4000);
    }
    reply.redirect(`/share?${new URLSearchParams(fields)}`, 303);
  });

  await registerApiRoutes(server, app);
  await registerGReader(server, app);

  // Static web UI (built with `npm run build:web`).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, "../../web/dist"), path.resolve(here, "../../../web/dist"), path.resolve(process.cwd(), "web/dist")];
  const webRoot = candidates.find((p) => fs.existsSync(path.join(p, "index.html")));
  if (webRoot) {
    await server.register(fastifyStatic, {
      root: webRoot,
      prefix: "/",
      index: ["index.html"],
      cacheControl: false,
      setHeaders(res, filePath) {
        // Hashed build assets never change; the shell, manifest and service worker must revalidate.
        const rel = path.relative(webRoot, filePath).split(path.sep).join("/");
        if (rel.startsWith("assets/")) res.header("cache-control", "public, max-age=31536000, immutable");
        else if (rel === "sw.js" || rel.endsWith(".html") || rel.endsWith(".webmanifest")) res.header("cache-control", "no-cache");
        else res.header("cache-control", "public, max-age=86400");
        if (rel === "sw.js") res.header("service-worker-allowed", "/");
        if (rel.endsWith(".webmanifest")) res.header("content-type", "application/manifest+json");
      },
    });
    server.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/") && !req.url.startsWith("/reader/")) return reply.sendFile("index.html");
      reply.code(404).send({ error: "not found" });
    });
  } else {
    server.get("/", async (_req, reply) =>
      reply.type("text/html").send(`<!doctype html><meta charset=utf-8><title>RSSListener</title><p>RSSListener API is running. Build the web UI with <code>npm run build:web</code>.</p>`),
    );
  }
  return server;
}

export function requireUser(req: FastifyRequest, reply: FastifyReply): User {
  if (!req.user) throw new HttpError(401, "authentication required");
  // CSRF: cookie-authenticated state changes must carry a custom header (blocked cross-site
  // without a CORS preflight, which we never grant).
  if (req.authVia === "cookie" && !["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers["x-requested-with"] !== "rsslistener") {
    throw new HttpError(403, "missing X-Requested-With header");
  }
  void reply;
  return req.user;
}

export function requireAdmin(req: FastifyRequest, reply: FastifyReply): User {
  const u = requireUser(req, reply);
  if (!u.is_admin) throw new HttpError(403, "admin only");
  return u;
}
