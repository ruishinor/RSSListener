// End-to-end smoke test of the server core without a browser. Usage: npx tsx scripts/dev/smoke.mts
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { App } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";

const rss = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Test &amp; Feed</title><link>http://example.com/</link>
<item><title>First post about climate policy</title><link>http://example.com/a?utm_source=rss</link><guid>a</guid><pubDate>Mon, 14 Dec 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>Hello <script>alert(1)</script><img src="/img.png"> world. The European Union agreed a new carbon tax framework on Monday after long negotiations between member states.</p><img src="http://feeds.feedburner.com/~r/x/~4/abc" width="1" height="1">]]></description></item>
<item><title>Second post</title><link>http://example.com/b</link><guid>b</guid><pubDate>Tue, 15 Dec 2026 10:00:00 GMT</pubDate><description>Plain &lt;b&gt;bold&lt;/b&gt; text</description></item>
</channel></rss>`;
let hits = 0;
const srv = http.createServer((req, res) => {
  hits++;
  if (req.headers["if-none-match"] === '"v1"') { res.writeHead(304); return res.end(); }
  res.writeHead(200, { "content-type": "application/rss+xml", etag: '"v1"' });
  res.end(rss);
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const port = (srv.address() as any).port;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsslistener-smoke-"));
const cfg = loadConfig({ RSSLISTENER_DATA_DIR: dir, ALLOW_PRIVATE_NETWORKS: "true", NODE_ENV: "test" });
const app = new App({ ...cfg, roles: new Set() });
const u = app.users.create("a@example.com", "password123");
const sub = app.sources.subscribe(u.id, { kind: "feed", url: `http://127.0.0.1:${port}/feed.xml` });
await app.worker.drain();
let list = app.items.list(u.id, {});
console.log("items", list.items.map(i => [i.id, i.title, i.url, i.read]));
console.log("source", app.sources.get(sub.source.id)?.title, app.sources.get(sub.source.id)?.etag, app.sources.get(sub.source.id)?.tier);
const item = app.items.get(u.id, list.items[1].id)!;
console.log("html", item.html);
console.log("search", app.items.list(u.id, { query: "carbon tax" }).items.map(i => i.title));
console.log("search title:", app.items.list(u.id, { query: "title:second" }).items.map(i => i.title));
app.sources.refresh(sub.source.id); await app.worker.drain();
console.log("hits", hits, "status", app.sources.get(sub.source.id)?.last_status);
console.log("counts", app.items.counts(u.id));
await app.stop(); srv.close();
