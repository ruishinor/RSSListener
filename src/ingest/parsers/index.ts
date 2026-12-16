import type { Enclosure, ParsedFeed, RawEntry } from "../../core/types.js";
import { cleanTitle } from "../../normalize/text.js";
import { attr, Element, elementChildren, innerHtml, kid, kids, lname, parseXml, text, textOf } from "./xml.js";

export class NotAFeedError extends Error {
  constructor(readonly looksLikeHtml: boolean) {
    super(looksLikeHtml ? "document is HTML, not a feed" : "unrecognized feed format");
  }
}

export type FeedFormat = "rss" | "atom" | "rdf" | "json" | "html" | "unknown";

/** Sniff the format from content (Content-Type headers are frequently wrong). */
export function detectFormat(body: string): FeedFormat {
  const head = body.slice(0, 4096).replace(/^﻿/, "").trimStart();
  if (head.startsWith("{")) return /jsonfeed\.org|"items"\s*:/.test(body.slice(0, 20000)) ? "json" : "unknown";
  const noProlog = head
    .replace(/<\?xml[^>]*\?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?xml-stylesheet[^>]*\?>/gi, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .trimStart();
  const root = noProlog.match(/^<([\w:.-]+)/)?.[1]?.toLowerCase();
  if (!root) {
    // Junk before the root (e.g. PHP warnings): scan for a known root element.
    if (/<rss[\s>]/i.test(body.slice(0, 20000))) return "rss";
    if (/<feed[\s>]/i.test(body.slice(0, 20000))) return "atom";
    return "unknown";
  }
  if (root === "rss") return "rss";
  if (root === "feed") return "atom";
  if (root.endsWith("rdf")) return "rdf";
  if (root === "html") return "html";
  if (/<html[\s>]/i.test(head) && !/<(rss|feed|rdf:rdf)[\s>]/i.test(head)) return "html";
  // Some feeds wrap the root in junk (e.g. PHP warnings): scan for a known root.
  if (/<rss[\s>]/i.test(body.slice(0, 20000))) return "rss";
  if (/<feed[\s>]/i.test(body.slice(0, 20000))) return "atom";
  return "unknown";
}

export function parseFeed(body: string, feedUrl?: string): ParsedFeed {
  const format = detectFormat(body);
  switch (format) {
    case "rss":
      return parseRss(body, feedUrl);
    case "atom":
      return parseAtom(body, feedUrl);
    case "rdf":
      return parseRdf(body, feedUrl);
    case "json":
      return parseJsonFeed(body);
    default:
      throw new NotAFeedError(format === "html");
  }
}

/** "1:02:03" | "62:03" | "3723" → seconds */
export function parseDuration(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
  const parts = s.split(":").map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return undefined;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

function mediaFrom(el: Element, entry: RawEntry): void {
  const encs = entry.enclosures ?? (entry.enclosures = []);
  const groups = [el, ...kids(el, "media:group")];
  for (const g of groups) {
    for (const mc of kids(g, "media:content")) {
      const url = attr(mc, "url");
      if (!url) continue;
      const type = attr(mc, "type") ?? (attr(mc, "medium") === "image" ? "image/*" : undefined);
      if (type?.startsWith("image") || attr(mc, "medium") === "image") {
        entry.imageUrl ??= url;
        continue;
      }
      if (!encs.some((e) => e.url === url))
        encs.push({
          url,
          type,
          length: Number(attr(mc, "fileSize")) || undefined,
          duration: Number(attr(mc, "duration")) || undefined,
        });
    }
    const thumb = kid(g, "media:thumbnail");
    if (thumb && attr(thumb, "url")) entry.imageUrl ??= attr(thumb, "url");
    const mdesc = kid(g, "media:description");
    if (mdesc && !entry.contentHtml && !entry.summaryHtml) entry.text = text(mdesc);
    const mtitle = kid(g, "media:title");
    if (mtitle && !entry.title) entry.title = text(mtitle);
    const community = kid(g, "media:community");
    const stats = community && kid(community, "media:statistics");
    if (stats && attr(stats, "views")) (entry.meta ??= {}).views = Number(attr(stats, "views"));
  }
}

function podcastFrom(el: Element, entry: RawEntry): void {
  const meta = (entry.meta ??= {});
  const dur = parseDuration(textOf(el, "itunes:duration"));
  if (dur) meta.duration = dur;
  const img = kid(el, "itunes:image");
  if (img && attr(img, "href")) entry.imageUrl ??= attr(img, "href");
  const transcripts = kids(el, "podcast:transcript")
    .map((t) => ({ url: attr(t, "url"), type: attr(t, "type"), lang: attr(t, "language") }))
    .filter((t) => t.url);
  if (transcripts.length) meta.transcripts = transcripts;
  const chapters = kid(el, "podcast:chapters");
  if (chapters && attr(chapters, "url")) meta.chaptersUrl = attr(chapters, "url");
  const episode = textOf(el, "itunes:episode");
  if (episode) meta.episode = Number(episode) || episode;
  const season = textOf(el, "itunes:season");
  if (season) meta.season = Number(season) || season;
  const explicit = textOf(el, "itunes:explicit");
  if (explicit) meta.explicit = /^(yes|true|explicit)$/i.test(explicit);
}

function rssEntry(item: Element, channelLang?: string): RawEntry {
  const entry: RawEntry = {};
  entry.title = innerHtml(kid(item, "title")) || undefined;
  // <link> may be missing, empty, or an atom:link.
  const link = kids(item, "link").map(text).find(Boolean);
  const atomLink = kids(item, "atom:link").find((l) => (attr(l, "rel") ?? "alternate") === "alternate");
  entry.url = link || attr(atomLink, "href");
  const guidEl = kid(item, "guid");
  const guid = text(guidEl);
  if (guid) {
    entry.guid = guid;
    const isPermaLink = (attr(guidEl, "isPermaLink") ?? "true").toLowerCase() !== "false";
    if (!entry.url && isPermaLink && /^https?:\/\//i.test(guid)) entry.url = guid;
  }
  const encoded = innerHtml(kid(item, "content:encoded"));
  const description = innerHtml(kid(item, "description"));
  if (encoded) {
    entry.contentHtml = encoded;
    if (description) entry.summaryHtml = description;
  } else entry.contentHtml = description || innerHtml(kid(item, "itunes:summary")) || undefined;
  entry.author =
    textOf(item, "dc:creator") || textOf(item, "author") || textOf(item, "itunes:author") || undefined;
  entry.published = textOf(item, "pubDate") || textOf(item, "dc:date") || textOf(item, "atom:published") || undefined;
  entry.updated = textOf(item, "atom:updated") || textOf(item, "dcterms:modified") || undefined;
  entry.categories = kids(item, "category").map(text).filter(Boolean);
  entry.commentsUrl = textOf(item, "comments") || undefined;
  entry.lang = channelLang;
  const encs: Enclosure[] = [];
  for (const enc of kids(item, "enclosure")) {
    const url = attr(enc, "url");
    if (!url) continue;
    const type = attr(enc, "type");
    if (type?.startsWith("image/")) {
      entry.imageUrl ??= url;
      continue;
    }
    encs.push({ url, type, length: Number(attr(enc, "length")) || undefined });
  }
  entry.enclosures = encs;
  mediaFrom(item, entry);
  podcastFrom(item, entry);
  const dur = entry.meta?.duration as number | undefined;
  if (dur) for (const e of entry.enclosures ?? []) e.duration ??= dur;
  return entry;
}

function hubsAndSelf(container: Element): { hubs: string[]; selfUrl?: string } {
  const links = [...kids(container, "atom:link"), ...kids(container, "link")];
  const hubs = links.filter((l) => attr(l, "rel") === "hub").map((l) => attr(l, "href")!).filter(Boolean);
  const self = links.find((l) => attr(l, "rel") === "self");
  return { hubs, selfUrl: attr(self, "href") };
}

export function parseRss(body: string, _feedUrl?: string): ParsedFeed {
  const doc = parseXml(body);
  const rss = elementChildren(doc).find((e) => lname(e.name) === "rss") ?? (doc as unknown as Element);
  const channel = kid(rss, "channel") ?? rss;
  const lang = textOf(channel, "language") || textOf(channel, "dc:language") || undefined;
  const items = [...kids(channel, "item"), ...(channel === rss ? [] : kids(rss, "item"))];
  const { hubs, selfUrl } = hubsAndSelf(channel);
  const ttl = Number(textOf(channel, "ttl"));
  const sy = syndication(channel);
  const image = kid(channel, "image");
  const itunesImage = kid(channel, "itunes:image");
  const entries = items.map((i) => rssEntry(i, lang));
  return {
    format: "rss",
    title: cleanInline(textOf(channel, "title")) || undefined,
    siteUrl: kids(channel, "link").map(text).find(Boolean) || undefined,
    description: textOf(channel, "description") || undefined,
    iconUrl: textOf(image ?? channel, "url") || attr(itunesImage, "href") || undefined,
    lang,
    hubs,
    selfUrl,
    ttlMinutes: Number.isFinite(ttl) && ttl > 0 ? ttl : undefined,
    updatePeriodSeconds: sy,
    podcast: !!kid(channel, "itunes:author") || entries.some((e) => e.enclosures?.some((x) => x.type?.startsWith("audio"))),
    entries,
  };
}

function syndication(channel: Element): number | undefined {
  const period = textOf(channel, "sy:updatePeriod").toLowerCase();
  if (!period) return undefined;
  const freq = Number(textOf(channel, "sy:updateFrequency")) || 1;
  const secs: Record<string, number> = { hourly: 3600, daily: 86400, weekly: 604800, monthly: 2592000, yearly: 31536000 };
  return secs[period] ? Math.round(secs[period] / freq) : undefined;
}

export function parseRdf(body: string, _feedUrl?: string): ParsedFeed {
  const doc = parseXml(body);
  const root = elementChildren(doc).find((e) => lname(e.name) === "rdf")!;
  const channel = kid(root, "channel") ?? root;
  const lang = textOf(channel, "dc:language") || undefined;
  const items = kids(root, "item").length ? kids(root, "item") : kids(channel, "item");
  const entries = items.map((item) => {
    const e = rssEntry(item, lang);
    e.guid ??= attr(item, "rdf:about");
    return e;
  });
  return {
    format: "rdf",
    title: cleanInline(textOf(channel, "title")) || undefined,
    siteUrl: textOf(channel, "link") || undefined,
    description: textOf(channel, "description") || undefined,
    lang,
    hubs: hubsAndSelf(channel).hubs,
    updatePeriodSeconds: syndication(channel),
    entries,
  };
}

function atomText(el: Element | undefined): string {
  if (!el) return "";
  const type = (attr(el, "type") ?? "text").toLowerCase();
  if (type === "xhtml" || type === "application/xhtml+xml") {
    const div = kids(el, "div", true)[0];
    return innerHtml(div ?? el);
  }
  if (type === "text" || type === "text/plain") {
    const t = text(el);
    // Escape so the text survives HTML processing verbatim.
    return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  return innerHtml(el);
}

function atomLinks(el: Element) {
  return kids(el, "link", true).map((l) => ({
    rel: (attr(l, "rel") ?? "alternate").toLowerCase(),
    href: attr(l, "href") ?? text(l),
    type: attr(l, "type"),
    length: Number(attr(l, "length")) || undefined,
    title: attr(l, "title"),
  }));
}

export function parseAtom(body: string, _feedUrl?: string): ParsedFeed {
  const doc = parseXml(body);
  const feed = elementChildren(doc).find((e) => lname(e.name) === "feed")!;
  const feedLang = attr(feed, "xml:lang");
  const feedBase = attr(feed, "xml:base");
  const links = atomLinks(feed);
  const entries: RawEntry[] = kids(feed, "entry", true).map((en) => {
    const e: RawEntry = {};
    const elinks = atomLinks(en);
    e.guid = textOf(en, "id") || undefined;
    e.title = atomText(kid(en, "title")) || undefined;
    const alt = elinks.find((l) => l.rel === "alternate" && (!l.type || l.type.includes("html"))) ?? elinks.find((l) => l.rel === "alternate");
    e.url = alt?.href;
    const content = kid(en, "content");
    const summary = kid(en, "summary");
    if (content && attr(content, "src")) e.meta = { contentSrc: attr(content, "src") };
    e.contentHtml = atomText(content) || undefined;
    e.summaryHtml = atomText(summary) || undefined;
    if (!e.contentHtml) {
      e.contentHtml = e.summaryHtml;
      e.summaryHtml = undefined;
    }
    const author = kid(en, "author") ?? kid(feed, "author");
    e.author = (author && (textOf(author, "name") || textOf(author, "email"))) || textOf(en, "dc:creator") || undefined;
    e.published = textOf(en, "published") || textOf(en, "issued") || textOf(en, "created") || textOf(en, "updated") || textOf(en, "modified") || undefined;
    e.updated = textOf(en, "updated") || textOf(en, "modified") || undefined;
    e.categories = kids(en, "category").map((c) => attr(c, "label") ?? attr(c, "term") ?? "").filter(Boolean);
    e.enclosures = elinks
      .filter((l) => l.rel === "enclosure" && l.href)
      .map((l) => ({ url: l.href, type: l.type, length: l.length, title: l.title }));
    e.lang = attr(en, "xml:lang") ?? feedLang;
    e.base = attr(en, "xml:base") ?? feedBase;
    mediaFrom(en, e);
    podcastFrom(en, e);
    const videoId = textOf(en, "yt:videoId");
    if (videoId) {
      e.kind = "video";
      (e.meta ??= {}).youtubeId = videoId;
      e.enclosures = [{ url: `https://www.youtube.com/watch?v=${videoId}`, type: "video/youtube", thumbnail: e.imageUrl }];
    }
    return e;
  });
  return {
    format: "atom",
    title: cleanInline(atomText(kid(feed, "title"))) || undefined,
    siteUrl: links.find((l) => l.rel === "alternate")?.href,
    description: textOf(feed, "subtitle") || textOf(feed, "tagline") || undefined,
    iconUrl: textOf(feed, "icon") || textOf(feed, "logo") || undefined,
    lang: feedLang,
    hubs: links.filter((l) => l.rel === "hub").map((l) => l.href),
    selfUrl: links.find((l) => l.rel === "self")?.href,
    podcast: entries.some((e) => e.enclosures?.some((x) => x.type?.startsWith("audio"))),
    entries,
  };
}

export function parseJsonFeed(body: string): ParsedFeed {
  let j: any;
  try {
    j = JSON.parse(body.replace(/^﻿/, ""));
  } catch {
    throw new NotAFeedError(false);
  }
  if (!j || !Array.isArray(j.items)) throw new NotAFeedError(false);
  const feedAuthor = j.authors?.[0]?.name ?? j.author?.name;
  const entries: RawEntry[] = j.items.map((it: any) => {
    const atts: Enclosure[] = Array.isArray(it.attachments)
      ? it.attachments
          .filter((a: any) => typeof a?.url === "string")
          .map((a: any) => ({
            url: a.url,
            type: a.mime_type,
            length: Number(a.size_in_bytes) || undefined,
            duration: Number(a.duration_in_seconds) || undefined,
            title: a.title,
          }))
      : [];
    return {
      guid: it.id != null ? String(it.id) : undefined,
      url: it.url ?? it.external_url,
      title: it.title,
      contentHtml: it.content_html,
      text: it.content_html ? undefined : it.content_text,
      summaryHtml: it.summary,
      imageUrl: it.image ?? it.banner_image,
      published: it.date_published ?? it.date_modified,
      updated: it.date_modified,
      author: it.authors?.[0]?.name ?? it.author?.name ?? feedAuthor,
      categories: Array.isArray(it.tags) ? it.tags.map(String) : [],
      enclosures: atts,
      lang: it.language ?? j.language,
    } satisfies RawEntry;
  });
  return {
    format: "json",
    title: j.title,
    siteUrl: j.home_page_url,
    description: j.description,
    iconUrl: j.icon ?? j.favicon,
    lang: j.language,
    hubs: Array.isArray(j.hubs) ? j.hubs.map((h: any) => h?.url).filter(Boolean) : [],
    selfUrl: j.feed_url,
    entries,
  };
}

function cleanInline(s: string): string {
  return cleanTitle(s);
}
