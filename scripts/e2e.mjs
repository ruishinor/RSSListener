// End-to-end check of the web app and PWA in a real browser (Playwright + Chromium).
// Starts a fixture site and a Reader server on a temporary data dir, then drives the UI.
// Usage: npm run build:web && npm run test:e2e
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
if (!fs.existsSync(path.join(root, "web/dist/index.html"))) throw new Error("Build the web UI first: npm run build:web");

const shots = process.env.E2E_SCREENSHOTS; // optional directory for screenshots
const shot = async (page, name) => shots && (await page.screenshot({ path: path.join(shots, `${name}.png`) }));

// ─── fixture site with a feed ───────────────────────────────────────────────
const posts = [
  ["Grid operators brace for record winter demand", "Utilities are adding reserve capacity and asking large customers to cut usage at peak times."],
  ["New battery plant opens outside the city", "The facility will store enough electricity to power 40,000 homes for four hours."],
  ["Council approves bike lane expansion", "Twelve kilometres of protected lanes will connect the university with the central station."],
  ["Heat pumps outsell gas boilers for the first time", "Third-quarter sales show a sharp shift in how households heat their homes."],
];
const site = http.createServer((req, res) => {
  const base = `http://localhost:${site.address().port}`;
  if (req.url === "/feed.xml") {
    res.writeHead(200, { "content-type": "application/rss+xml" });
    return res.end(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>City Ledger</title><link>${base}/</link>${posts
        .map(([t, b], i) => `<item><title>${t}</title><link>${base}/post/${i}?utm_source=rss</link><guid>p${i}</guid><pubDate>${new Date(Date.now() - i * 3600e3).toUTCString()}</pubDate><description><![CDATA[<p>${b}</p>]]></description></item>`)
        .join("")}</channel></rss>`,
    );
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<html><head><title>City Ledger</title><link rel="alternate" type="application/rss+xml" title="City Ledger" href="/feed.xml"></head><body><article><h1>Post</h1><p>${"Full text. ".repeat(50)}</p></article></body></html>`);
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const sitePort = site.address().port;

// ─── Reader server ──────────────────────────────────────────────────────────
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reader-e2e-"));
const port = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${port}`;
const server = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "serve"], {
  cwd: root,
  env: { ...process.env, READER_DATA_DIR: dataDir, PORT: String(port), HOST: "127.0.0.1", PUBLIC_URL: BASE, ALLOW_PRIVATE_NETWORKS: "true", SMTP_INBOUND_PORT: "0", NODE_ENV: "production" },
  stdio: ["ignore", "ignore", "inherit"],
});
const cleanup = () => {
  server.kill();
  site.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
};
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${BASE}/healthz`)).ok) break;
  } catch {}
  if (i > 60) throw new Error("server did not start");
  await new Promise((r) => setTimeout(r, 250));
}

const browser = await chromium.launch();
const results = [];
const check = (name, ok) => {
  results.push([name, ok]);
  console.log(`${ok ? "✓" : "✗"} ${name}`);
};
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE);
  await page.getByText("New here? Create an account").click();
  await page.getByLabel("Email").fill("e2e@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("button", { name: "+ Add" }).click();
  await page.getByLabel("Address").fill(`http://localhost:${sitePort}/`);
  await page.getByRole("button", { name: "Find" }).click();
  await page.getByRole("button", { name: "Subscribe" }).first().click();
  await page.locator(".row").first().waitFor({ timeout: 20000 });
  check("discovers a feed from a web page, subscribes and shows its articles", (await page.locator(".row").count()) === posts.length);
  await shot(page, "list");

  await page.keyboard.press("j");
  await page.locator(".article h1").waitFor();
  check("keyboard navigation opens the first article", (await page.locator(".article h1").textContent()) === posts[0][0]);
  check("tracking parameters are stripped from links", !(await page.locator(".article h1 a").getAttribute("href")).includes("utm_"));
  await page.keyboard.press("s");
  await page.getByRole("button", { name: "Summarize" }).click();
  await page.locator(".enrichment").waitFor();
  check("summaries work without any AI model configured", (await page.locator(".enrichment").textContent()).includes("Built-in summary"));
  await shot(page, "reader");

  await page.getByLabel("Search").fill("battery OR heat");
  await page.keyboard.press("Enter");
  await page.getByText("Save as alert").waitFor();
  await page.waitForTimeout(300);
  check("search with OR returns matching articles", (await page.locator(".row").count()) === 2);
  await page.getByText("Save as alert").click();
  await page.locator(".editor-preview li").first().waitFor();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".nav-row", { hasText: "battery OR heat" }).waitFor();
  await page.locator(".row").first().waitFor();
  check("a saved monitor keeps the current matches", (await page.locator(".row").count()) === 2);

  const sw = await page.evaluate(async () => !!(await navigator.serviceWorker.ready).active);
  check("service worker is active", sw);
  const manifest = await page.evaluate(async () => (await fetch("/manifest.webmanifest")).json());
  check("manifest declares icons, share target and standalone display", manifest.display === "standalone" && !!manifest.share_target && manifest.icons.some((i) => i.purpose === "maskable"));

  await page.reload();
  await page.locator(".row").first().waitFor();
  await ctx.setOffline(true);
  await page.reload();
  await page.locator(".row").first().waitFor({ timeout: 10000 });
  check("works offline from cache", (await page.locator(".badge.offline").count()) === 1 && (await page.locator(".row").count()) > 0);
  await page.locator(".row").last().click();
  await page.waitForTimeout(300);
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(1500);
  const pending = await page.evaluate(() => JSON.parse(localStorage.getItem("reader-outbox") ?? "[]").length);
  check("changes made offline are synced when back online", pending === 0);

  const m = await browser.newContext({ ...devices["Pixel 7"] });
  await m.addCookies(await ctx.cookies());
  const mp = await m.newPage();
  await mp.goto(BASE);
  await mp.locator(".row").first().waitFor();
  await shot(mp, "mobile-list");
  await mp.locator(".row").nth(1).click();
  await mp.locator(".article h1").waitFor();
  check("mobile shows the article full-screen", !(await mp.locator(".list-pane").isVisible()));
  await shot(mp, "mobile-reader");
  await mp.goBack();
  await mp.locator(".row").first().waitFor();
  check("back button returns to the list on mobile", await mp.locator(".list-pane").isVisible());

  // Share target: POST like the OS share sheet would (the service worker handles it).
  await page.goto(BASE);
  await page.evaluate(async (url) => {
    const f = new FormData();
    f.set("title", "Shared");
    f.set("text", `Look at this ${url}`);
    const res = await fetch("/share", { method: "POST", body: f, redirect: "manual" });
    return res.type;
  }, `http://localhost:${sitePort}/post/9`);
  await page.goto(`${BASE}/share?text=${encodeURIComponent(`see http://localhost:${sitePort}/post/9`)}`);
  await page.getByText("Saved to Read later").waitFor({ timeout: 15000 });
  check("shared links are saved to Read later", true);

  check("no uncaught page errors", errors.length === 0);
  if (errors.length) console.log(errors);
} finally {
  await browser.close();
  cleanup();
}
const failed = results.filter(([, ok]) => !ok);
assert.equal(failed.length, 0, `${failed.length} E2E checks failed`);
console.log(`\nAll ${results.length} E2E checks passed.`);
