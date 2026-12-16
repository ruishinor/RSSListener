import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import { sanitizeHtml } from "./sanitize.js";
import { absolutize } from "./urls.js";
import { cleanTitle } from "./text.js";

export interface PageMeta {
  title?: string;
  description?: string;
  image?: string;
  author?: string;
  published?: string;
  siteName?: string;
  lang?: string;
  canonical?: string;
  icon?: string;
}

export function parseDom(html: string): Document {
  // linkedom needs a root element; bare fragments (some servers send them) would crash later.
  const { document } = parseHTML(/<html[\s>]/i.test(html) ? html : `<!doctype html><html><head></head><body>${html}</body></html>`);
  return document as unknown as Document;
}

/** OpenGraph / Twitter / schema-ish metadata from a page. */
export function extractPageMeta(doc: Document, pageUrl: string): PageMeta {
  const meta = (sel: string) => doc.querySelector(sel)?.getAttribute("content")?.trim() || undefined;
  const link = (sel: string) => {
    const href = doc.querySelector(sel)?.getAttribute("href");
    return href ? absolutize(href, pageUrl) : undefined;
  };
  return {
    title: meta('meta[property="og:title"]') ?? meta('meta[name="twitter:title"]') ?? (cleanTitle(doc.querySelector("title")?.textContent ?? "") || undefined),
    description: meta('meta[property="og:description"]') ?? meta('meta[name="description"]'),
    image: absolutize(meta('meta[property="og:image"]') ?? meta('meta[name="twitter:image"]'), pageUrl),
    author: meta('meta[name="author"]') ?? meta('meta[property="article:author"]'),
    published: meta('meta[property="article:published_time"]') ?? meta('meta[name="date"]') ?? doc.querySelector("time[datetime]")?.getAttribute("datetime") ?? undefined,
    siteName: meta('meta[property="og:site_name"]'),
    lang: doc.documentElement?.getAttribute("lang") ?? undefined,
    canonical: link('link[rel="canonical"]'),
    icon: link('link[rel="icon"]') ?? link('link[rel="shortcut icon"]') ?? link('link[rel="apple-touch-icon"]'),
  };
}

export interface Article {
  title: string;
  html: string;
  text: string;
  excerpt?: string;
  byline?: string;
  meta: PageMeta;
}

/** Mozilla Readability full-article extraction, then our sanitizer. */
export function extractArticle(html: string, pageUrl: string): Article | null {
  const doc = parseDom(html);
  const meta = extractPageMeta(doc, pageUrl);
  // Readability mutates the document; meta is read first.
  const reader = new Readability(doc as any, { charThreshold: 300, keepClasses: false });
  const parsed = reader.parse();
  if (!parsed || !parsed.content) return null;
  const clean = sanitizeHtml(parsed.content, { base: pageUrl });
  return {
    title: cleanTitle(parsed.title ?? meta.title ?? ""),
    html: clean.html,
    text: (parsed.textContent ?? "").replace(/\s+\n/g, "\n").trim(),
    excerpt: parsed.excerpt ?? meta.description,
    byline: parsed.byline ?? meta.author,
    meta,
  };
}
