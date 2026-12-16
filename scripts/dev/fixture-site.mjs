// A small local website with an RSS feed, for trying RSSListener without internet sources.
// Usage: node scripts/dev/fixture-site.mjs [port]  →  add http://localhost:<port>/ in RSSListener.
import http from "node:http";
const port = Number(process.argv[2] || 8098);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const now = Date.now();
const posts = [
  ["Grid operators brace for record winter demand", "Utilities across the region are preparing for the coldest season in a decade, adding reserve capacity and asking large customers to cut usage at peak times."],
  ["New battery plant opens outside the city", "The facility will store enough electricity to power 40,000 homes for four hours, smoothing out supply from nearby wind farms."],
  ["Council approves bike lane expansion", "Twelve kilometres of protected lanes will be built over the next two years, connecting the university with the central station."],
  ["Local bakery wins national award", "The family-run shop took first prize for its sourdough, beating more than 300 entries from across the country."],
  ["Heat pumps outsell gas boilers for the first time", "Sales figures for the third quarter show a sharp shift in how households heat their homes, helped by new subsidies."],
];
const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>City Ledger</title><link>http://localhost:${port}/</link><description>Local news</description>
${posts.map(([t, b], i) => `<item><title>${t}</title><link>http://localhost:${port}/post/${i}?utm_source=rss</link><guid>p${i}</guid><pubDate>${new Date(now - i * 3.5 * 3600e3).toUTCString()}</pubDate><description><![CDATA[<p>${b}</p><p>${b.split(" ").reverse().join(" ")}.</p><img src="/img/${i}.png" alt="">]]></description></item>`).join("\n")}
</channel></rss>`;
http.createServer((req, res) => {
  if (req.url === "/feed.xml") { res.writeHead(200, { "content-type": "application/rss+xml" }); return res.end(rss); }
  if (req.url.startsWith("/img/")) { res.writeHead(200, { "content-type": "image/png" }); return res.end(png); }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<html><head><title>City Ledger</title><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body><article><h1>Post</h1><p>${"Full article text. ".repeat(40)}</p></article></body></html>`);
}).listen(port, () => console.log("fixture on", port));
