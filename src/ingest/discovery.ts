import { parseDom } from "../normalize/readability.js";
import { absolutize } from "../normalize/urls.js";

export interface FeedCandidate {
  url: string;
  title?: string;
  type?: string;
}

const FEED_TYPES = /(rss|atom|rdf|feed)\+xml|application\/(feed\+)?json|text\/xml|application\/xml/i;

/** Feed autodiscovery: <link rel=alternate>, then in-page links that look like feeds. */
export function discoverFeeds(html: string, pageUrl: string): FeedCandidate[] {
  const doc = parseDom(html);
  const out: FeedCandidate[] = [];
  const seen = new Set<string>();
  const add = (href: string | null | undefined, title?: string, type?: string) => {
    const abs = absolutize(href, pageUrl);
    if (!abs || seen.has(abs) || !/^https?:/i.test(abs)) return;
    seen.add(abs);
    out.push({ url: abs, title: title?.trim() || undefined, type });
  };
  for (const l of Array.from(doc.querySelectorAll("link[rel][href]"))) {
    const rel = (l.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
    const type = l.getAttribute("type") ?? "";
    if (rel.includes("alternate") && FEED_TYPES.test(type) && !/oembed/i.test(type)) {
      // Skip comment feeds when a main feed exists.
      add(l.getAttribute("href"), l.getAttribute("title") ?? undefined, type);
    }
  }
  if (!out.length) {
    for (const a of Array.from(doc.querySelectorAll("a[href]"))) {
      const href = a.getAttribute("href") ?? "";
      if (/(\/feed\/?$|\/rss\/?$|\.rss$|\/atom\.xml$|\/feed\.xml$|\/rss\.xml$|\/index\.xml$|\/feed\.json$|[?&]feed=rss2?)/i.test(href)) {
        add(href, a.textContent ?? undefined);
      }
    }
  }
  // Prefer main feeds over comment feeds.
  return out.sort((a, b) => Number(/comment/i.test(a.title ?? a.url)) - Number(/comment/i.test(b.title ?? b.url)));
}

export const COMMON_FEED_PATHS = [
  "/feed",
  "/rss",
  "/feed.xml",
  "/rss.xml",
  "/atom.xml",
  "/index.xml",
  "/feed.json",
  "/feeds/posts/default",
  "/?feed=rss2",
];
