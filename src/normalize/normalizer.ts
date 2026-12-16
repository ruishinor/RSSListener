import { escapeText, escapeAttribute } from "entities";
import type { Enclosure, ItemKind, NormalizedItem, RawEntry, SourceKind } from "../core/types.js";
import { sha256Hex } from "../util/crypto.js";
import { parseDate } from "./dates.js";
import { sanitizeHtml } from "./sanitize.js";
import { cleanTitle, detectLanguage, htmlToText, normalizeLang, tokenize, truncate, wordCount } from "./text.js";
import { absolutize, canonicalUrl, stripTracking } from "./urls.js";

export interface NormalizeContext {
  feedUrl?: string;
  siteUrl?: string;
  sourceKind: SourceKind;
  feedLang?: string;
  fetchedAt: number;
  defaultKind?: ItemKind;
}

/** Plain text (social posts, JSON content_text) → safe HTML with links and paragraphs. */
export function textToHtml(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .map((para) => {
      const linked = escapeText(para).replace(
        /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g,
        (u) => `<a href="${escapeAttribute(u.replace(/&amp;/g, "&"))}">${u}</a>`,
      );
      return `<p>${linked.replace(/\n/g, "<br>")}</p>`;
    })
    .join("");
}

export function contentHash(title: string, text: string): string {
  return sha256Hex(tokenize(title).join(" ") + "\n" + tokenize(text).join(" "));
}

function inferKind(raw: RawEntry, enclosures: Enclosure[], ctx: NormalizeContext, text: string, hadTitle: boolean): ItemKind {
  if (raw.kind) return raw.kind;
  if (ctx.sourceKind === "email") return "email";
  if (ctx.sourceKind === "upload") return "document";
  if (enclosures.some((e) => e.type?.startsWith("audio"))) return "podcast";
  if (enclosures.some((e) => e.type?.startsWith("video"))) return "video";
  if (ctx.defaultKind) return ctx.defaultKind;
  if (!hadTitle && wordCount(text) < 120) return "post";
  return "article";
}

/** Convert a parser/adapter entry into the unified item schema. Returns null for junk entries. */
export function normalizeEntry(raw: RawEntry, ctx: NormalizeContext): NormalizedItem | null {
  const base = (raw.base && absolutize(raw.base, ctx.feedUrl)) || ctx.siteUrl || ctx.feedUrl;
  const rawUrl = absolutize(raw.url, base);
  const url = rawUrl && /^https?:/i.test(rawUrl) ? stripTracking(rawUrl) : undefined;

  let sourceHtml = raw.contentHtml ?? raw.summaryHtml ?? "";
  if (!sourceHtml && raw.text) sourceHtml = textToHtml(raw.text);
  const youtubeId = raw.meta?.youtubeId as string | undefined;
  if (youtubeId) {
    const desc = raw.text ? textToHtml(raw.text) : sourceHtml;
    sourceHtml = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(youtubeId)}" width="640" height="360" allowfullscreen></iframe>${desc}`;
  }
  const sanitized = sanitizeHtml(sourceHtml, { base: url ?? base });
  const html = sanitized.html;
  const text = htmlToText(html);

  const hadTitle = !!cleanTitle(raw.title);
  let title = cleanTitle(raw.title);
  if (!title) {
    const firstLine = text.split("\n").find((l) => l.trim()) ?? "";
    title = truncate(firstLine, 120) || url || "(untitled)";
  }
  if (!text && !hadTitle && !url) return null;

  const summarySource =
    raw.contentHtml && raw.summaryHtml ? htmlToText(sanitizeHtml(raw.summaryHtml, { base: url ?? base }).html) : text;
  const summary = truncate(summarySource.replace(/\s+/g, " ").trim(), 300);

  const fetchedAt = ctx.fetchedAt;
  let publishedAt = parseDate(raw.published) ?? parseDate(raw.updated) ?? fetchedAt;
  // Clamp future dates (bad clocks / scheduled posts leaking early).
  if (publishedAt > fetchedAt + 3600_000) publishedAt = fetchedAt;
  if (publishedAt < Date.UTC(1995, 0, 1)) publishedAt = fetchedAt;
  const updatedAt = parseDate(raw.updated);

  const seen = new Set<string>();
  const enclosures: Enclosure[] = [];
  for (const e of raw.enclosures ?? []) {
    const abs = absolutize(e.url, base);
    if (!abs || seen.has(abs) || !/^https?:/i.test(abs)) continue;
    seen.add(abs);
    enclosures.push({ ...e, url: abs, thumbnail: absolutize(e.thumbnail, base) });
  }

  const kind = inferKind(raw, enclosures, ctx, text, hadTitle);
  const imageUrl =
    absolutize(raw.imageUrl, base) ?? sanitized.images.find((i) => !i.startsWith("data:")) ?? enclosures.find((e) => e.thumbnail)?.thumbnail;
  const lang = normalizeLang(raw.lang) ?? normalizeLang(ctx.feedLang) ?? detectLanguage(`${title}\n${text}`);
  const categories = [...new Set((raw.categories ?? []).map((c) => cleanTitle(c)).filter(Boolean))].slice(0, 20);

  const guid = (raw.guid?.trim() || url || sha256Hex(`${title}\n${publishedAt}\n${text.slice(0, 500)}`)).slice(0, 2000);
  const meta: Record<string, unknown> = { ...(raw.meta ?? {}) };
  if (raw.commentsUrl) meta.commentsUrl = absolutize(raw.commentsUrl, base);
  if (sanitized.trackersRemoved) meta.trackersRemoved = sanitized.trackersRemoved;

  return {
    guid,
    url,
    canonicalUrl: canonicalUrl(url),
    title,
    author: raw.author ? cleanTitle(raw.author).replace(/^[^\s@]+@[^\s@]+\s*\((.+)\)$/, "$1").slice(0, 200) : undefined,
    html,
    text,
    summary,
    kind,
    lang,
    imageUrl: imageUrl && /^https?:/i.test(imageUrl) ? imageUrl : undefined,
    enclosures,
    categories,
    meta,
    wordCount: wordCount(text),
    publishedAt,
    updatedAt,
    contentHash: contentHash(title, text),
  };
}
