import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/api/server.js";
import type { App } from "../src/app.js";
import { LOREM, makeApp } from "./helpers.js";

let app: App;
let server: FastifyInstance;
let cookie = "";
const XRW = { "x-requested-with": "rsslistener" };

beforeAll(async () => {
  app = makeApp({ REGISTRATION: "closed" });
  server = await buildServer(app);
});
afterAll(async () => {
  await server.close();
  await app.stop();
});

const api = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  server.inject({ method, url, payload: payload as any, headers: { cookie, ...XRW, ...headers } });

describe("REST API", () => {
  it("serves health and security headers", async () => {
    const r = await server.inject({ method: "GET", url: "/healthz" });
    expect(r.json()).toEqual({ ok: true });
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it("lets the first user register even when registration is closed, then closes it", async () => {
    const r = await server.inject({ method: "POST", url: "/api/auth/register", payload: { email: "admin@example.com", password: "correct horse" } });
    expect(r.statusCode).toBe(200);
    cookie = String(r.headers["set-cookie"]).split(";")[0];
    expect(cookie).toMatch(/^rsslistener_session=/);
    expect(String(r.headers["set-cookie"])).toMatch(/HttpOnly/i);
    const r2 = await server.inject({ method: "POST", url: "/api/auth/register", payload: { email: "second@example.com", password: "correct horse" } });
    expect(r2.statusCode).toBe(403);
  });

  it("rejects bad logins and unauthenticated requests", async () => {
    expect((await server.inject({ method: "POST", url: "/api/auth/login", payload: { email: "admin@example.com", password: "nope" } })).statusCode).toBe(401);
    expect((await server.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(401);
    expect((await api("GET", "/api/me")).json()).toMatchObject({ email: "admin@example.com", isAdmin: true });
  });

  it("requires the CSRF header for cookie-authenticated mutations", async () => {
    const r = await server.inject({ method: "POST", url: "/api/subscriptions/push", payload: { title: "x" }, headers: { cookie } });
    expect(r.statusCode).toBe(403);
  });

  it("accepts pushed items, lists, searches and updates state", async () => {
    const r = await api("POST", "/api/subscriptions/push", { title: "Alerts", folder: "Ops" });
    const { pushUrl } = r.json();
    const path = new URL(pushUrl).pathname;
    const push = await server.inject({
      method: "POST",
      url: path,
      payload: { items: [{ id: "a1", url: "https://alerts.example/1", title: "Disk almost full on db-1", body: LOREM("disk", 40) }, { id: "a2", title: "Deploy finished", body: "All good." }] },
    });
    expect(push.statusCode).toBe(202);
    expect(push.json().accepted).toBe(2);
    expect((await server.inject({ method: "POST", url: "/push/wrong", payload: {} })).statusCode).toBe(404);

    const list = (await api("GET", "/api/items?stream=folder:Ops")).json();
    expect(list.items).toHaveLength(2);
    const search = (await api("GET", `/api/items?q=${encodeURIComponent("disk -deploy")}`)).json();
    expect(search.items.map((i: any) => i.title)).toEqual(["Disk almost full on db-1"]);
    expect((await api("GET", `/api/items?q=${encodeURIComponent("/(unclosed/")}`)).statusCode).toBe(400);

    const id = search.items[0].id;
    expect((await api("POST", "/api/items/state", { ids: [id], read: true, starred: true })).json().changed).toBe(1);
    const counts = (await api("GET", "/api/counts")).json();
    expect(counts.starred).toBe(1);
    const item = (await api("GET", `/api/items/${id}`)).json();
    expect(item).toMatchObject({ read: true, starred: true });
    expect((await api("GET", "/api/items/999999")).statusCode).toBe(404);
  });

  it("previews and creates monitoring rules", async () => {
    const prev = (await api("POST", "/api/rules/preview", { query: "disk OR deploy" })).json();
    expect(prev.count).toBe(2);
    const bad = await api("POST", "/api/rules", { name: "x", query: "ok", actions: [{ type: "nuke" }] });
    expect(bad.statusCode).toBe(400);
    const r = await api("POST", "/api/rules", { name: "Disk", query: "disk", actions: [{ type: "tag", tag: "infra" }], applyToExisting: true });
    expect(r.statusCode).toBe(200);
    expect((await api("GET", "/api/items?stream=tag:infra")).json().items).toHaveLength(1);

    // Toggling one field must not reset the others.
    const m = (await api("POST", "/api/rules", { name: "Mon", kind: "monitor", query: "deploy", actions: [{ type: "star" }] })).json();
    const patched = (await api("PATCH", `/api/rules/${m.id}`, { enabled: false })).json();
    expect(patched).toMatchObject({ kind: "monitor", enabled: false, actions: [{ type: "star" }] });
  });

  it("exposes outgoing feeds publicly by unguessable token", async () => {
    const o = (await api("POST", "/api/outputs", { name: "Ops", stream: "folder:Ops" })).json();
    const url = new URL(o.urls.rss).pathname;
    const feed = await server.inject({ method: "GET", url });
    expect(feed.statusCode).toBe(200);
    expect(feed.body).toContain("Disk almost full");
    expect((await server.inject({ method: "GET", url: "/out/nope.rss" })).statusCode).toBe(404);
  });

  it("supports bearer API tokens without CSRF headers", async () => {
    const t = (await api("POST", "/api/tokens", { name: "cli" })).json();
    expect(t.token).toMatch(/^rdr_/);
    const r = await server.inject({ method: "POST", url: "/api/subscriptions/push", payload: { title: "via token" }, headers: { authorization: `Bearer ${t.token}` } });
    expect(r.statusCode).toBe(200);
    expect((await server.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer rdr_invalid" } })).statusCode).toBe(401);
  });

  it("exports OPML and personal data", async () => {
    const opml = await api("GET", "/api/opml/export");
    expect(opml.headers["content-type"]).toContain("opml");
    expect(opml.body).toContain("<opml");
    const dump = (await api("GET", "/api/me/export")).json();
    expect(dump.user.email).toBe("admin@example.com");
    expect(JSON.stringify(dump)).not.toMatch(/password_hash|secret_enc/);
  });
});

describe("Google Reader API", () => {
  let auth = "";
  it("logs in with ClientLogin", async () => {
    const r = await server.inject({ method: "POST", url: "/accounts/ClientLogin", payload: "Email=admin%40example.com&Passwd=correct%20horse", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(r.statusCode).toBe(200);
    auth = r.body.match(/Auth=(\S+)/)![1];
  });
  const g = (method: "GET" | "POST", url: string, payload?: string) =>
    server.inject({ method, url, payload, headers: { authorization: `GoogleLogin auth=${auth}`, ...(payload ? { "content-type": "application/x-www-form-urlencoded" } : {}) } });

  it("lists subscriptions, tags, unread counts and stream contents", async () => {
    const subs = (await g("GET", "/reader/api/0/subscription/list?output=json")).json();
    expect(subs.subscriptions.some((s: any) => s.title === "Alerts")).toBe(true);
    const tags = (await g("GET", "/reader/api/0/tag/list?output=json")).json();
    expect(tags.tags.map((t: any) => t.id)).toContain("user/-/state/com.google/starred");
    const unread = (await g("GET", "/reader/api/0/unread-count?output=json")).json();
    expect(unread.unreadcounts.find((c: any) => c.id === "user/-/state/com.google/reading-list").count).toBe(1);
    const ids = (await g("GET", "/reader/api/0/stream/items/ids?s=user/-/state/com.google/reading-list&n=50")).json();
    expect(ids.itemRefs).toHaveLength(2);
    const contents = (await g("POST", "/reader/api/0/stream/items/contents", ids.itemRefs.map((r: any) => `i=${r.id}`).join("&"))).json();
    expect(contents.items).toHaveLength(2);
    expect(contents.items[0].id).toMatch(/^tag:google\.com,2005:reader\/item\/[0-9a-f]{16}$/);
  });

  it("marks items read through edit-tag and mark-all-as-read", async () => {
    const token = (await g("GET", "/reader/api/0/token")).body;
    const ids = (await g("GET", "/reader/api/0/stream/items/ids?s=user/-/state/com.google/reading-list&xt=user/-/state/com.google/read")).json();
    expect(ids.itemRefs).toHaveLength(1);
    const r = await g("POST", "/reader/api/0/edit-tag", `T=${token}&i=${ids.itemRefs[0].id}&a=user/-/state/com.google/read`);
    expect(r.body).toBe("OK");
    const after = (await g("GET", "/reader/api/0/unread-count?output=json")).json();
    expect(after.unreadcounts.find((c: any) => c.id === "user/-/state/com.google/reading-list")?.count ?? 0).toBe(0);
    expect((await server.inject({ method: "GET", url: "/reader/api/0/tag/list", headers: { cookie } })).statusCode).toBe(401);
  });
});
