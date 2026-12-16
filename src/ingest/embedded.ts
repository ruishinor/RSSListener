import { parseDocument, DomUtils } from "htmlparser2";
import type { RawEntry } from "../core/types.js";
import { absolutize } from "../normalize/urls.js";
import { cleanTitle, truncate } from "../normalize/text.js";

/**
 * Structured data that pages embed for search engines and their own scripts:
 *  - JSON-LD (`<script type="application/ld+json">`, schema.org): articles, lists, products,
 *    job postings, events, videos, podcast episodes
 *  - Next.js page data (`<script id="__NEXT_DATA__">`) and Nuxt (`window.__NUXT__` is code, so only
 *    `<script id="__NUXT_DATA__" type="application/json">` is read)
 *
 * Many sites that build their page with JavaScript still ship this data in the first HTML
 * response. Reading it is fast and cheap, so it runs before any headless browser.
 */

type Json = unknown;
type Obj = Record<string, Json>;

const MAX_SCRIPT_BYTES = 2_000_000;
const ARTICLE_TYPES = /^(Article|NewsArticle|BlogPosting|Report|ScholarlyArticle|TechArticle|AnalysisNewsArticle|OpinionNewsArticle|ReviewNewsArticle|LiveBlogPosting|SocialMediaPosting|DiscussionForumPosting|Review|Recipe|HowTo|JobPosting|Event|VideoObject|PodcastEpisode|Episode|Product|Course|CreativeWork|WebPage)$/;

export interface EmbeddedData {
  /** Entries found in the data, newest first when dates are known. */
  entries: RawEntry[];
  /** Short "key: value" lines describing the page itself (price, availability…), for change detection. */
  facts: string[];
  /** Which kinds of data were found. */
  sources: Array<"json-ld" | "next" | "nuxt">;
}

export function extractEmbedded(html: string, pageUrl: string): EmbeddedData {
  const doc = parseDocument(html);
  const scripts = DomUtils.findAll((e) => e.name === "script", doc.children);
  const ld: Json[] = [];
  const app: Array<{ kind: "next" | "nuxt"; data: Json }> = [];
  for (const s of scripts) {
    const type = (s.attribs.type ?? "").toLowerCase();
    const id = s.attribs.id ?? "";
    if (type !== "application/ld+json" && id !== "__NEXT_DATA__" && id !== "__NUXT_DATA__") continue;
    const text = DomUtils.textContent(s);
    if (!text.trim() || text.length > MAX_SCRIPT_BYTES) continue;
    let data: Json;
    try {
      data = JSON.parse(text.trim().replace(/^<!--|-->$/g, ""));
    } catch {
      continue;
    }
    if (type === "application/ld+json") ld.push(data);
    else app.push({ kind: id === "__NEXT_DATA__" ? "next" : "nuxt", data });
  }

  const sources = new Set<EmbeddedData["sources"][number]>();
  const nodes = ld.flatMap(flattenLd);
  if (nodes.length) sources.add("json-ld");

  const entries = new Map<string, RawEntry>();
  const add = (e: RawEntry | undefined) => {
    if (!e?.url || !e.title) return;
    if (!entries.has(e.url)) entries.set(e.url, e);
  };
  const page = normalizeUrl(pageUrl);

  // Lists first (an index page says which items it lists), then standalone items that are
  // not the page itself.
  for (const n of nodes.filter((n) => hasType(n, /^(ItemList|BreadcrumbList)$/) && !hasType(n, /^BreadcrumbList$/))) {
    for (const li of asArray(n.itemListElement)) {
      const item = isObj(li) ? (isObj(li.item) ? (li.item as Obj) : li) : undefined;
      if (item) add(ldEntry(item, pageUrl));
      else if (typeof li === "string") add({ url: absolutize(li, pageUrl) ?? undefined, title: undefined });
    }
  }
  for (const n of nodes) {
    if (!hasType(n, ARTICLE_TYPES) || hasType(n, /^WebPage$/)) continue;
    const e = ldEntry(n, pageUrl);
    if (e?.url && normalizeUrl(e.url) === page) continue;
    add(e);
  }

  if (entries.size < 3) {
    for (const { kind, data } of app) {
      const found = appDataEntries(data, pageUrl);
      if (found.length >= 3) {
        sources.add(kind);
        for (const e of found) add(e);
        break;
      }
    }
  }

  const list = [...entries.values()].slice(0, 100);
  const dated = list.every((e) => e.published);
  if (dated) list.sort((a, b) => Date.parse(String(b.published)) - Date.parse(String(a.published)));
  return { entries: list, facts: pageFacts(nodes, pageUrl), sources: [...sources] };
}

// ─── JSON-LD ─────────────────────────────────────────────────────────────────

function flattenLd(data: Json): Obj[] {
  const out: Obj[] = [];
  const visit = (x: Json, depth: number) => {
    if (depth > 4) return;
    if (Array.isArray(x)) return x.forEach((y) => visit(y, depth + 1));
    if (!isObj(x)) return;
    if (Array.isArray(x["@graph"])) visit(x["@graph"], depth + 1);
    if (x["@type"]) out.push(x);
    // Pages often nest the main entity: WebPage → mainEntity → ItemList
    if (isObj(x.mainEntity) || Array.isArray(x.mainEntity)) visit(x.mainEntity, depth + 1);
  };
  visit(data, 0);
  return out;
}

function ldEntry(n: Obj, pageUrl: string): RawEntry | undefined {
  const title = str(n.headline) ?? str(n.name) ?? str(n.title);
  const url = absolutize(str(n.url) ?? str(n["@id"]) ?? str((n.mainEntityOfPage as Obj | undefined)?.["@id"]) ?? str(n.mainEntityOfPage), pageUrl);
  if (!title || !url || !/^https?:/i.test(url)) return undefined;
  const image = firstImage(n.image ?? n.thumbnailUrl, pageUrl);
  const author = names(n.author ?? n.creator ?? n.hiringOrganization ?? n.organizer);
  const published = str(n.datePublished) ?? str(n.uploadDate) ?? str(n.datePosted) ?? str(n.startDate) ?? str(n.dateCreated);
  const description = str(n.description) ?? str(n.abstract);
  const extra = facts(n);
  const text = [description, ...extra].filter(Boolean).join("\n");
  const type = types(n);
  return {
    guid: url,
    url,
    title: cleanTitle(title),
    author,
    published,
    updated: str(n.dateModified),
    text: text ? truncate(text, 600) : undefined,
    imageUrl: image,
    categories: asArray(n.keywords ?? n.articleSection)
      .flatMap((k) => (typeof k === "string" ? k.split(",") : []))
      .map((k) => k.trim())
      .filter(Boolean)
      .slice(0, 10),
    kind: type.some((t) => /VideoObject/.test(t)) ? "video" : type.some((t) => /PodcastEpisode|Episode/.test(t)) ? "podcast" : undefined,
    meta: { structuredType: type.join(",") },
  };
}

/** Facts about the page's own main thing (a product page, a job, an event). */
function pageFacts(nodes: Obj[], pageUrl: string): string[] {
  const page = normalizeUrl(pageUrl);
  const main = nodes.filter((n) => hasType(n, /^(Product|JobPosting|Event|Offer|AggregateOffer|SoftwareApplication|Book|Course|Place|LocalBusiness|Organization)$/));
  const own = main.filter((n) => {
    const u = str(n.url) ?? str(n["@id"]);
    return !u || normalizeUrl(absolutize(u, pageUrl) ?? "") === page;
  });
  const out: string[] = [];
  for (const n of (own.length ? own : main).slice(0, 5)) {
    const name = str(n.name) ?? str(n.title);
    const f = facts(n);
    if (name || f.length) out.push([name, ...f].filter(Boolean).join(" · "));
  }
  return out;
}

/** Plain-language facts that people watch for: price, stock, dates, place, salary, rating. */
function facts(n: Obj): string[] {
  const out: string[] = [];
  for (const o of asArray(n.offers).filter(isObj).slice(0, 3)) {
    const price = str(o.price) ?? str(o.lowPrice);
    const cur = str(o.priceCurrency) ?? "";
    if (price) out.push(`Price: ${price}${o.highPrice ? `–${str(o.highPrice)}` : ""} ${cur}`.trim());
    const av = str(o.availability);
    if (av) out.push(`Availability: ${av.replace(/^https?:\/\/schema\.org\//, "").replace(/([a-z])([A-Z])/g, "$1 $2")}`);
  }
  const salary = n.baseSalary as Obj | undefined;
  if (isObj(salary)) {
    const v = salary.value as Obj | undefined;
    const amount = isObj(v) ? (str(v.value) ?? [str(v.minValue), str(v.maxValue)].filter(Boolean).join("–")) : str(salary.value);
    if (amount) out.push(`Salary: ${amount} ${str(salary.currency) ?? ""}${isObj(v) && str(v.unitText) ? ` per ${str(v.unitText)!.toLowerCase()}` : ""}`.trim());
  }
  const place = n.jobLocation ?? n.location;
  const placeName = asArray(place)
    .filter(isObj)
    .map((p) => str(p.name) ?? str((p.address as Obj | undefined)?.addressLocality))
    .filter(Boolean)[0];
  if (placeName) out.push(`Place: ${placeName}`);
  if (str(n.startDate) && hasType(n, /^Event$/)) out.push(`Starts: ${str(n.startDate)}`);
  if (str(n.validThrough)) out.push(`Open until: ${str(n.validThrough)}`);
  const rating = n.aggregateRating as Obj | undefined;
  if (isObj(rating) && str(rating.ratingValue)) out.push(`Rating: ${str(rating.ratingValue)}${str(rating.reviewCount) ? ` (${str(rating.reviewCount)} reviews)` : ""}`);
  return out;
}

// ─── Next.js / Nuxt page data ───────────────────────────────────────────────

const TITLE_KEYS = ["title", "headline", "name"];
const URL_KEYS = ["url", "href", "link", "permalink", "canonicalUrl", "path", "uri"];
const DATE_KEYS = ["publishedAt", "published_at", "datePublished", "date", "createdAt", "created_at", "pubDate", "firstPublishedAt"];
const TEXT_KEYS = ["description", "excerpt", "summary", "subtitle", "teaser", "standfirst", "dek"];
const IMAGE_KEYS = ["image", "imageUrl", "image_url", "thumbnail", "thumbnailUrl", "coverImage", "featuredImage"];

/** Find the largest array of objects that look like articles (title + link), anywhere in the data. */
function appDataEntries(data: Json, pageUrl: string): RawEntry[] {
  let best: RawEntry[] = [];
  let visited = 0;
  const visit = (x: Json, depth: number) => {
    if (depth > 12 || ++visited > 50_000) return;
    if (Array.isArray(x)) {
      if (x.length >= 3 && x.filter(isObj).length >= x.length * 0.8) {
        const found = x.filter(isObj).map((o) => appEntry(o, pageUrl)).filter((e): e is RawEntry => !!e);
        const uniq = new Set(found.map((e) => e.url)).size;
        if (uniq >= 3 && found.length >= x.length * 0.6 && uniq > best.length) best = found;
      }
      for (const y of x) visit(y, depth + 1);
    } else if (isObj(x)) {
      for (const v of Object.values(x)) if (typeof v === "object" && v) visit(v, depth + 1);
    }
  };
  visit(data, 0);
  const seen = new Set<string>();
  return best.filter((e) => !seen.has(e.url!) && seen.add(e.url!)).slice(0, 100);
}

function appEntry(o: Obj, pageUrl: string): RawEntry | undefined {
  const title = pickStr(o, TITLE_KEYS);
  if (!title || title.length < 8 || title.length > 300) return undefined;
  let link = pickStr(o, URL_KEYS);
  if (!link && typeof o.slug === "string") return undefined; // a bare slug can't be turned into a reliable address
  if (!link || (!/^https?:\/\//i.test(link) && !link.startsWith("/"))) return undefined;
  link = absolutize(link, pageUrl) ?? undefined;
  if (!link) return undefined;
  if (new URL(link).hostname.replace(/^www\./, "") !== new URL(pageUrl).hostname.replace(/^www\./, "") && !/^https?:\/\//i.test(pickStr(o, URL_KEYS) ?? "")) return undefined;
  const date = pickStr(o, DATE_KEYS);
  const img = IMAGE_KEYS.map((k) => o[k]).find(Boolean);
  return {
    guid: link,
    url: link,
    title: cleanTitle(title),
    text: pickStr(o, TEXT_KEYS) ? truncate(pickStr(o, TEXT_KEYS)!, 500) : undefined,
    published: date && !Number.isNaN(Date.parse(date)) ? date : undefined,
    author: names(o.author ?? o.authors),
    imageUrl: firstImage(img, pageUrl),
  };
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function isObj(x: Json): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
function asArray(x: Json): Json[] {
  return x === undefined || x === null ? [] : Array.isArray(x) ? x : [x];
}
function str(x: Json): string | undefined {
  if (typeof x === "string") return x.trim() || undefined;
  if (typeof x === "number" && Number.isFinite(x)) return String(x);
  return undefined;
}
function pickStr(o: Obj, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = str(o[k]);
    if (v) return v;
  }
  return undefined;
}
function types(n: Obj): string[] {
  return asArray(n["@type"]).filter((t): t is string => typeof t === "string").map((t) => t.replace(/^https?:\/\/schema\.org\//, ""));
}
function hasType(n: Obj, re: RegExp): boolean {
  return types(n).some((t) => re.test(t));
}
function names(x: Json): string | undefined {
  const list = asArray(x)
    .map((a) => (typeof a === "string" ? a : isObj(a) ? str(a.name) : undefined))
    .filter((s): s is string => !!s);
  return list.length ? list.slice(0, 3).join(", ") : undefined;
}
function firstImage(x: Json, pageUrl: string): string | undefined {
  for (const i of asArray(x)) {
    const u = typeof i === "string" ? i : isObj(i) ? (str(i.url) ?? str(i.contentUrl) ?? str(i.src)) : undefined;
    const abs = u ? absolutize(u, pageUrl) : null;
    if (abs && /^https?:/i.test(abs)) return abs;
  }
  return undefined;
}
function normalizeUrl(u: string): string {
  try {
    const x = new URL(u);
    x.hash = "";
    return `${x.hostname.replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "")}${x.search}`;
  } catch {
    return u;
  }
}
