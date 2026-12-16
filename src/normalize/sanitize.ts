import { parseDocument } from "htmlparser2";
import { type AnyNode, type Element, isTag, isText, isCDATA } from "domhandler";
import { encodeXML, escapeAttribute, escapeText } from "entities";
import { absolutize, stripTracking } from "./urls.js";

/**
 * Allowlist HTML sanitizer for untrusted feed/page/email content (Miniflux/bluemonday-style).
 * - drops scripts, styles, forms, event handlers, inline styles, classes/ids
 * - resolves relative URLs, un-lazies images, strips tracking pixels and tracking params
 * - allows a small set of privacy-friendly embeds (YouTube via youtube-nocookie, Vimeo, …)
 */

const DROP_WITH_CONTENT = new Set([
  "script", "style", "template", "object", "embed", "applet", "form", "input", "button", "select",
  "textarea", "option", "link", "meta", "base", "frame", "frameset", "svg", "math", "canvas", "dialog",
  "head", "title", "noembed", "param", "portal", "slot",
]);

const ALLOWED: Record<string, string[]> = {
  a: ["href", "title"],
  abbr: ["title"], acronym: ["title"], address: [], article: [], aside: [],
  audio: ["src", "controls", "preload", "loop", "muted"],
  b: [], bdi: [], bdo: ["dir"], big: [], blockquote: ["cite"], br: [], caption: [], cite: [], code: [],
  col: ["span"], colgroup: ["span"], dd: [], del: ["cite", "datetime"], details: ["open"], dfn: [],
  div: [], dl: [], dt: [], em: [], figcaption: [], figure: [], footer: [],
  h1: [], h2: [], h3: [], h4: [], h5: [], h6: [], header: [], hr: [], i: [],
  iframe: ["src", "width", "height", "allowfullscreen", "title"],
  img: ["src", "srcset", "alt", "title", "width", "height", "sizes"],
  ins: ["cite", "datetime"], kbd: [], li: ["value"], mark: [], ol: ["start", "reversed", "type"],
  p: [], picture: [], pre: [], q: ["cite"], rp: [], rt: [], ruby: [], s: [], samp: [], section: [],
  small: [], source: ["src", "srcset", "type", "media", "sizes"], span: [], strike: [], strong: [],
  sub: [], summary: [], sup: [], table: [], tbody: [], td: ["colspan", "rowspan"], tfoot: [],
  th: ["colspan", "rowspan", "scope"], thead: [], time: ["datetime"], tr: [],
  track: ["src", "kind", "srclang", "label"], tt: [], u: [], ul: [], var: [],
  video: ["src", "poster", "controls", "preload", "width", "height", "loop", "muted", "playsinline"],
  wbr: [],
};
const GLOBAL_ATTRS = ["title", "lang", "dir"];
const VOID = new Set(["br", "hr", "img", "source", "track", "wbr", "col"]);
const URL_ATTRS = new Set(["href", "src", "cite", "poster"]);
const BLOCK_EMPTY_REMOVABLE = new Set(["p", "div", "span", "section", "article", "figure", "li", "b", "strong", "em", "i", "font"]);
const JUNK_CLASS = /\b(feedflare|sharedaddy|jp-relatedposts|social-share|share-buttons|wp-block-jetpack|mf-viral|addtoany)\b/i;

const TRACKER_HOSTS = [
  "feeds.feedburner.com", "feedproxy.google.com", "pixel.wp.com", "stats.wordpress.com",
  "www.google-analytics.com", "ssl.google-analytics.com", "google-analytics.com", "doubleclick.net",
  "feedsportal.com", "pixel.quantserve.com", "sb.scorecardresearch.com", "rss.buysellads.com",
  "feeds.wordpress.com", "list-manage.com", "ct.sendgrid.net", "mandrillapp.com", "pagead2.googlesyndication.com",
  "pixel.mathtag.com", "bat.bing.com", "facebook.com/tr", "analytics.twitter.com", "t.co/i/adsct",
  "api.segment.io", "track.hubspot.com", "mailtrack.io", "email.mg.substack.com", "eotrx.substackcdn.com",
  "open.convertkit-mail.com", "beehiiv.com/o/", "mail.beehiiv.com", "tracking.tldrnewsletter.com",
  "pixel.app.returnpath.net", "trk.klclick.com", "links.e.", "click.e.", "a.pub.network",
];
const TRACKER_PATH = /(\/|^)(pixel|beacon|track(ing)?|open(ed)?|imp(ression)?|1x1|spacer|blank|t)\.(gif|png|jpe?g|php|aspx?)$|\/~r\/|\/~ff\/|\/e2t\/to\/|\/wf\/open\b|\/track\/open|\/o\/[A-Za-z0-9_-]{20,}$/i;

const EMBED_HOSTS: Array<[RegExp, (u: URL) => string]> = [
  [/^(www\.)?youtube(-nocookie)?\.com$/, (u) => `https://www.youtube-nocookie.com${u.pathname}${u.search}`],
  [/^player\.vimeo\.com$/, (u) => `https://player.vimeo.com${u.pathname}?dnt=1`],
  [/^w\.soundcloud\.com$/, (u) => u.toString()],
  [/^(\w+\.)?bandcamp\.com$/, (u) => u.toString()],
  [/^open\.spotify\.com$/, (u) => u.toString()],
  [/^embed\.podcasts\.apple\.com$/, (u) => u.toString()],
  [/^(www\.)?dailymotion\.com$/, (u) => u.toString()],
  [/^archive\.org$/, (u) => u.toString()],
  [/^player\.twitch\.tv$/, (u) => u.toString()],
  [/^(www\.)?ted\.com$/, (u) => u.toString()],
];

export function isTrackerUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const hp = (u.hostname + u.pathname).toLowerCase();
  if (TRACKER_HOSTS.some((h) => hp.includes(h))) return true;
  return TRACKER_PATH.test(u.pathname);
}

function isTinyDimension(v: string | undefined): boolean {
  if (v === undefined) return false;
  const n = parseFloat(v);
  return Number.isFinite(n) && n <= 1;
}

export function embedUrl(src: string): string | undefined {
  try {
    const u = new URL(src);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    for (const [re, fn] of EMBED_HOSTS) if (re.test(u.hostname)) return fn(u);
  } catch {
    /* ignore */
  }
  return undefined;
}

export interface SanitizeOptions {
  /** Base URL for resolving relative links. */
  base?: string;
  /** Remove images (e.g. text-only digests). */
  dropImages?: boolean;
}

export interface SanitizeResult {
  html: string;
  images: string[];
  trackersRemoved: number;
}

function safeUrl(value: string, base: string | undefined, attrName: string, tag: string): string | undefined {
  const v = value.trim().replace(/[\u0000-\u001F\u007F]/g, "");
  if (!v) return undefined;
  if (/^data:/i.test(v)) {
    return tag === "img" && /^data:image\/(png|gif|jpe?g|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(v) ? v : undefined;
  }
  if (tag === "a" && attrName === "href" && /^(mailto|tel|xmpp|magnet):/i.test(v)) return v;
  if (v.startsWith("#") && tag === "a") return v;
  const abs = absolutize(v, base);
  if (!abs || !/^https?:/i.test(abs)) return undefined;
  return tag === "a" ? stripTracking(abs) : abs;
}

function rewriteSrcset(value: string, base: string | undefined): string {
  return value
    .split(/,\s+(?=\S)/)
    .map((part) => {
      const [u, ...desc] = part.trim().split(/\s+/);
      const abs = safeUrl(u, base, "src", "img");
      return abs && !abs.startsWith("data:") ? [abs, ...desc].join(" ") : "";
    })
    .filter(Boolean)
    .join(", ");
}

export function sanitizeHtml(input: string, opts: SanitizeOptions = {}): SanitizeResult {
  const doc = parseDocument(input ?? "", { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  const images: string[] = [];
  let trackersRemoved = 0;
  const base = opts.base;

  const emitChildren = (nodes: AnyNode[]): string => nodes.map(emit).join("");

  function emit(node: AnyNode): string {
    if (isText(node)) return escapeText(node.data);
    if (isCDATA(node)) return emitChildren(node.children);
    if (!isTag(node)) return ""; // comments, directives, processing instructions
    const el = node as Element;
    const tag = el.name.toLowerCase();
    if (DROP_WITH_CONTENT.has(tag)) return "";
    const cls = el.attribs.class ?? "";
    if (cls && JUNK_CLASS.test(cls)) return "";
    if (el.attribs.hidden !== undefined || /display\s*:\s*none/i.test(el.attribs.style ?? "")) return "";
    const allowed = ALLOWED[tag];
    if (!allowed) return emitChildren(el.children); // unwrap unknown / presentational tags

    const a = { ...el.attribs };
    const out: Record<string, string> = {};

    if (tag === "img") {
      // Un-lazy: prefer real source from data-* attributes.
      const lazy = a["data-src"] ?? a["data-lazy-src"] ?? a["data-original"] ?? a["data-orig-file"] ?? a["data-url"] ?? a["data-hi-res-src"];
      if (lazy && (!a.src || /^data:|placeholder|blank|spacer|lazy/i.test(a.src))) a.src = lazy;
      const lazySet = a["data-srcset"] ?? a["data-lazy-srcset"];
      if (lazySet) a.srcset = lazySet;
      if (opts.dropImages) return "";
      if (isTinyDimension(a.width) && isTinyDimension(a.height)) {
        trackersRemoved++;
        return "";
      }
      const src = a.src ? safeUrl(a.src, base, "src", "img") : undefined;
      if (!src && !a.srcset) return "";
      if (src && !src.startsWith("data:") && isTrackerUrl(src)) {
        trackersRemoved++;
        return "";
      }
      if (src) images.push(src);
    }

    if (tag === "iframe") {
      const src = a.src ?? a["data-src"];
      const embed = src ? embedUrl(absolutize(src, base) ?? "") : undefined;
      if (!embed) {
        // Replace non-allowlisted iframes with a plain link.
        const abs = src ? safeUrl(src, base, "href", "a") : undefined;
        return abs ? `<p><a href="${escapeAttribute(abs)}" rel="noopener noreferrer nofollow" target="_blank">${escapeText(abs)}</a></p>` : "";
      }
      out.src = embed;
      out.sandbox = "allow-scripts allow-same-origin allow-popups allow-presentation";
      out.referrerpolicy = "no-referrer";
      out.loading = "lazy";
      out.allowfullscreen = "";
      for (const k of ["width", "height", "title"]) if (a[k]) out[k] = a[k];
      return `<iframe${renderAttrs(out)}></iframe>`;
    }

    for (const [k, v] of Object.entries(a)) {
      if (!allowed.includes(k) && !GLOBAL_ATTRS.includes(k)) continue;
      if (k.startsWith("on")) continue;
      if (URL_ATTRS.has(k)) {
        const safe = safeUrl(v, base, k, tag);
        if (!safe) continue;
        out[k] = safe;
      } else if (k === "srcset") {
        const s = rewriteSrcset(v, base);
        if (s) out[k] = s;
      } else if ((k === "width" || k === "height") && !/^\d{1,5}(%|px)?$/.test(v.trim())) {
        continue;
      } else {
        out[k] = v;
      }
    }

    if (tag === "a") {
      if (out.href && !out.href.startsWith("#")) {
        out.rel = "noopener noreferrer nofollow";
        out.target = "_blank";
      }
    }
    if (tag === "img") out.loading = "lazy";
    if (tag === "audio" || tag === "video") {
      out.controls = "";
      out.preload = "none";
      if (tag === "video") out.playsinline = "";
    }

    if (VOID.has(tag)) return `<${tag}${renderAttrs(out)}>`;
    const inner = emitChildren(el.children);
    if (BLOCK_EMPTY_REMOVABLE.has(tag) && !inner.replace(/&nbsp;| |\s/g, "")) return "";
    if (tag === "a" && !out.href) return inner;
    return `<${tag}${renderAttrs(out)}>${inner}</${tag}>`;
  }

  const html = emitChildren(doc.children)
    .replace(/(<br>\s*){3,}/g, "<br><br>")
    .trim();
  return { html, images, trackersRemoved };
}

function renderAttrs(attrs: Record<string, string>): string {
  return Object.entries(attrs)
    .map(([k, v]) => (v === "" ? ` ${k}` : ` ${k}="${escapeAttribute(v)}"`))
    .join("");
}

/**
 * Rewrite media URLs in already-sanitized HTML (render-time media proxy). Operates on the
 * sanitizer's own output, so a light parse is sufficient.
 */
export function rewriteMediaUrls(html: string, rewrite: (url: string) => string): string {
  const doc = parseDocument(html, { decodeEntities: true });
  const walk = (nodes: AnyNode[]): string =>
    nodes
      .map((n) => {
        if (isText(n)) return escapeText(n.data);
        if (!isTag(n)) return "";
        const el = n as Element;
        const attrs: Record<string, string> = { ...el.attribs };
        if (["img", "audio", "video", "source", "track"].includes(el.name)) {
          if (attrs.src && /^https?:/i.test(attrs.src)) attrs.src = rewrite(attrs.src);
          if (attrs.poster && /^https?:/i.test(attrs.poster)) attrs.poster = rewrite(attrs.poster);
          if (attrs.srcset)
            attrs.srcset = attrs.srcset
              .split(/,\s+(?=\S)/)
              .map((p) => {
                const [u, ...d] = p.trim().split(/\s+/);
                return [/^https?:/i.test(u) ? rewrite(u) : u, ...d].join(" ");
              })
              .join(", ");
        }
        const open = `<${el.name}${renderAttrs(attrs)}>`;
        return VOID.has(el.name) ? open : `${open}${walk(el.children)}</${el.name}>`;
      })
      .join("");
  return walk(doc.children);
}

export { encodeXML };
