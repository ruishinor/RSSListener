import { createRequire } from "node:module";
import dns from "node:dns/promises";
import { isPrivateAddress } from "./fetch.js";
import { log } from "../log.js";

/**
 * Optional headless-browser renderer for JavaScript-heavy pages (Playwright/Chromium).
 * Loaded lazily; when Playwright is not installed the feature reports itself unavailable.
 * Every request the page makes is checked against private address ranges (SSRF).
 */

export interface RenderResult {
  html: string;
  status: number;
  url: string;
  screenshot?: Buffer;
}

const BLOCKED_RESOURCE_TYPES = new Set(["font", "media", "websocket", "eventsource", "manifest"]);
const TRACKERS = /google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|segment\.io|scorecardresearch|quantserve|adservice|adsystem/i;

let browserPromise: Promise<any> | null = null;

function loadPlaywright(): any | null {
  try {
    const require = createRequire(import.meta.url);
    return require("playwright");
  } catch {
    return null;
  }
}

export function browserAvailable(): boolean {
  return loadPlaywright() !== null;
}

async function getBrowser(): Promise<any> {
  if (!browserPromise) {
    const pw = loadPlaywright();
    if (!pw) throw new Error("browser rendering unavailable: install playwright");
    browserPromise = pw.chromium.launch({ args: ["--disable-dev-shm-usage"] });
  }
  return browserPromise;
}

const hostCheckCache = new Map<string, boolean>();
async function hostIsPublic(hostname: string): Promise<boolean> {
  const cached = hostCheckCache.get(hostname);
  if (cached !== undefined) return cached;
  try {
    const addrs = await dns.lookup(hostname, { all: true });
    const ok = addrs.every((a) => !isPrivateAddress(a.address));
    hostCheckCache.set(hostname, ok);
    return ok;
  } catch {
    return false;
  }
}

export async function renderPage(
  url: string,
  opts: { userAgent: string; allowPrivate: boolean; timeoutMs?: number; screenshot?: boolean },
): Promise<RenderResult> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent: opts.userAgent,
    javaScriptEnabled: true,
    viewport: { width: 1280, height: 1600 },
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    await page.route("**/*", async (route: any) => {
      const req = route.request();
      try {
        const u = new URL(req.url());
        if (!/^https?:$/.test(u.protocol) && u.protocol !== "data:") return route.abort();
        if (BLOCKED_RESOURCE_TYPES.has(req.resourceType()) || TRACKERS.test(u.hostname)) return route.abort();
        if (!opts.allowPrivate && u.protocol !== "data:" && !(await hostIsPublic(u.hostname))) return route.abort();
        return route.continue();
      } catch {
        return route.abort();
      }
    });
    const res = await page.goto(url, { waitUntil: "networkidle", timeout: opts.timeoutMs ?? 30_000 });
    const html = await page.content();
    const screenshot = opts.screenshot ? await page.screenshot({ fullPage: false, type: "png" }) : undefined;
    return { html, status: res?.status() ?? 0, url: page.url(), screenshot };
  } finally {
    await context.close().catch((e: Error) => log.debug({ err: e.message }, "browser context close failed"));
  }
}

export async function closeBrowser(): Promise<void> {
  if (browserPromise) {
    const b = await browserPromise.catch(() => null);
    browserPromise = null;
    await b?.close().catch(() => {});
  }
}

/** Pixel difference ratio between two PNG screenshots (0..1). */
export async function screenshotDiffRatio(a: Buffer, b: Buffer): Promise<number> {
  const { PNG } = await import("pngjs");
  const pa = PNG.sync.read(a);
  const pb = PNG.sync.read(b);
  if (pa.width !== pb.width || pa.height !== pb.height) return 1;
  let diff = 0;
  const total = pa.width * pa.height;
  for (let i = 0; i < pa.data.length; i += 4) {
    const d = Math.abs(pa.data[i] - pb.data[i]) + Math.abs(pa.data[i + 1] - pb.data[i + 1]) + Math.abs(pa.data[i + 2] - pb.data[i + 2]);
    if (d > 48) diff++;
  }
  return diff / total;
}

/** Detect anti-bot interstitials (we do not bypass them; we escalate or report). */
export function looksLikeChallenge(status: number, body: string): boolean {
  if (![403, 429, 503].includes(status) && body.length > 20000) return false;
  return /cf-browser-verification|challenge-platform|cf_chl_|Just a moment\.\.\.|Attention Required! \| Cloudflare|DDoS protection by|captcha-delivery|perimeterx|px-captcha|Please enable JS and disable any ad blocker/i.test(
    body.slice(0, 50000),
  );
}
