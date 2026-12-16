import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { b64url, decryptPayload, encryptPayload, fromB64url, generateVapidKeys, vapidAuthorization } from "../src/delivery/webpush.js";
import type { App } from "../src/app.js";
import { fixtureServer, makeApp, type Fixture } from "./helpers.js";

/** A browser-side push subscription: P-256 key pair plus a 16-byte auth secret. */
function userAgentKeys() {
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  return { ua, p256dh: b64url(ua.getPublicKey()), auth: b64url(crypto.randomBytes(16)) };
}

function verifyVapid(header: string, publicKey: string, endpoint: string) {
  const m = header.match(/^vapid t=([^,]+), k=(.+)$/);
  expect(m).not.toBeNull();
  const [h, c, sig] = m![1].split(".");
  expect(m![2]).toBe(publicKey);
  const pub = fromB64url(publicKey);
  const key = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33)) }, format: "jwk" });
  expect(crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, fromB64url(sig))).toBe(true);
  const claims = JSON.parse(fromB64url(c).toString());
  expect(claims.aud).toBe(new URL(endpoint).origin);
  expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
  return claims;
}

describe("Web Push crypto (RFC 8291 / RFC 8292)", () => {
  it("round-trips an encrypted payload", () => {
    const { ua, p256dh, auth } = userAgentKeys();
    const body = encryptPayload(Buffer.from('{"title":"hi"}'), p256dh, auth);
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(body.readUInt8(20)).toBe(65);
    expect(decryptPayload(body, ua, auth).toString()).toBe('{"title":"hi"}');
  });

  it("matches the RFC 8291 test vector", () => {
    // RFC 8291 §5: fixed keys, salt and plaintext produce a known ciphertext.
    const as = crypto.createECDH("prime256v1");
    as.setPrivateKey(fromB64url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
    const body = encryptPayload(Buffer.from("When I grow up, I want to be a watermelon"), "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", "BTBZMqHH6r4Tts7J_aSIgg", {
      salt: fromB64url("DGv6ra1nlYgDCS1FRnbzlw"),
      serverKeys: as,
    });
    expect(b64url(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("signs VAPID tokens with ES256", () => {
    const keys = generateVapidKeys();
    verifyVapid(vapidAuthorization("https://push.example.net/send/abc", keys, "mailto:ops@example.org"), keys.publicKey, "https://push.example.net/send/abc");
  });
});

describe("Web Push delivery", () => {
  let app: App;
  let pushService: Fixture;
  let status = 201;
  beforeAll(async () => {
    pushService = await fixtureServer((_req, res) => {
      res.writeHead(status);
      res.end();
    });
    app = makeApp();
  });
  afterAll(async () => {
    await app.stop();
    await pushService.close();
  });

  it("delivers rule alerts to subscribed devices and forgets expired ones", async () => {
    const u = app.users.create("push@example.com", "password123");
    const { ua, p256dh, auth } = userAgentKeys();
    const endpoint = `${pushService.url}/wpush/device1`;
    app.push.subscribe(u.id, { endpoint, keys: { p256dh, auth } }, "test");

    const src = app.sources.findOrCreate("feed", "https://alerts.example/feed", {}, null, "Alerts Example");
    app.db.run("INSERT INTO subscriptions(user_id, source_id, created_at) VALUES (?,?,?)", u.id, src.id, Date.now());
    app.db.run(
      "INSERT INTO rules(user_id, name, kind, query, actions, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
      u.id,
      "Outages",
      "monitor",
      "outage",
      JSON.stringify([{ type: "push" }]),
      Date.now(),
      Date.now(),
    );
    app.rules.invalidate();
    app.pipeline.ingest(src, [{ guid: "1", url: "https://alerts.example/1", title: "Major outage in eu-west", contentHtml: "<p>Investigating.</p>" }], { via: "poll" });
    await app.worker.drain();

    const req = pushService.requests.at(-1)!;
    expect(req.url).toBe("/wpush/device1");
    expect(req.headers["content-encoding"]).toBe("aes128gcm");
    expect(req.headers.ttl).toBe("86400");
    verifyVapid(String(req.headers.authorization), app.push.vapid().publicKey, endpoint);
    // The fixture records bodies as UTF-8 text, so capture raw bytes with a second endpoint:
    const raw = await captureRaw(app, u.id, endpoint);
    const msg = JSON.parse(decryptPayload(raw, ua, auth).toString());
    expect(msg).toMatchObject({ title: "RSSListener", url: "/" });

    status = 410;
    await app.push.notify(u.id, { title: "x" }, { rateLimit: false });
    expect(app.push.count(u.id)).toBe(0);
  });

  it("rejects malformed subscriptions", () => {
    const u = app.users.create("push2@example.com", "password123");
    expect(() => app.push.subscribe(u.id, { endpoint: "https://push.example/x", keys: { p256dh: "short", auth: "x" } })).toThrow(/invalid/);
  });
});

/** Send a test notification to a one-off raw-body server and return the encrypted bytes. */
async function captureRaw(app: App, userId: number, endpoint: string): Promise<Buffer> {
  const http = await import("node:http");
  let body: Buffer = Buffer.alloc(0);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      body = Buffer.concat(chunks);
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  app.db.run("UPDATE push_subscriptions SET endpoint=? WHERE user_id=?", `http://127.0.0.1:${port}/raw`, userId);
  await app.push.notify(userId, { title: "RSSListener", body: "test", url: "/" }, { rateLimit: false });
  await new Promise<void>((r) => server.close(() => r()));
  app.db.run("UPDATE push_subscriptions SET endpoint=? WHERE user_id=?", endpoint, userId);
  return body;
}
