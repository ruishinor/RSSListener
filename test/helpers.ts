import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { App } from "../src/app.js";
import { loadConfig } from "../src/config.js";

export function makeApp(env: Record<string, string> = {}): App {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsslistener-test-"));
  const cfg = loadConfig({ RSSLISTENER_DATA_DIR: dir, ALLOW_PRIVATE_NETWORKS: "true", NODE_ENV: "test", ...env });
  return new App({ ...cfg, roles: new Set() });
}

export interface Fixture {
  url: string;
  close: () => Promise<void>;
  requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;
}

export async function fixtureServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void): Promise<Fixture> {
  const requests: Fixture["requests"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export function rss(items: Array<{ title: string; link: string; guid?: string; date?: string; body?: string }>, title = "Fixture feed"): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>${title}</title><link>http://example.com/</link>
${items
  .map(
    (i) => `<item><title>${i.title}</title><link>${i.link}</link><guid>${i.guid ?? i.link}</guid><pubDate>${i.date ?? new Date().toUTCString()}</pubDate><description><![CDATA[${i.body ?? ""}]]></description></item>`,
  )
  .join("\n")}
</channel></rss>`;
}

export const LOREM = (seed: string, words = 120) => {
  const vocab = "the government announced new measures on energy prices while opposition leaders criticized the plan saying households would pay more during the winter months analysts expect inflation to ease next year as supply chains recover".split(" ");
  let s = 0;
  for (const c of seed) s = (s * 31 + c.charCodeAt(0)) >>> 0;
  const out: string[] = [];
  for (let i = 0; i < words; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    out.push(vocab[s % vocab.length]);
  }
  return out.join(" ") + ".";
};
