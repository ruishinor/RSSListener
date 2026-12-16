import type { SourceKind } from "../core/types.js";

/**
 * Platform resolvers: map a URL a user pastes (channel, profile, subreddit, podcast page…)
 * to a fetchable source. Inspired by RSSHub/RSS-Bridge routes, but only using official or
 * public endpoints; closed platforms go through a bridge the operator configures.
 */

export interface SourceOption {
  kind: SourceKind;
  url: string;
  title?: string;
  config?: Record<string, unknown>;
  note?: string;
}

export interface ResolverDeps {
  fetchText: (url: string) => Promise<string>;
  bridges: { rsshub?: string; rssBridge?: string };
}

type Resolver = (u: URL, deps: ResolverDeps) => Promise<SourceOption[] | null> | SourceOption[] | null;

const youtube: Resolver = async (u, deps) => {
  if (!/(^|\.)youtube\.com$/.test(u.hostname) && u.hostname !== "youtu.be") return null;
  const list = u.searchParams.get("list");
  if (list) return [{ kind: "feed", url: `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(list)}`, note: "YouTube playlist" }];
  const ch = u.pathname.match(/^\/channel\/(UC[\w-]{20,})/);
  if (ch) return [{ kind: "feed", url: `https://www.youtube.com/feeds/videos.xml?channel_id=${ch[1]}`, note: "YouTube channel" }];
  if (/^\/(@[\w.-]+|c\/[\w.-]+|user\/[\w.-]+)/.test(u.pathname)) {
    const user = u.pathname.match(/^\/user\/([\w.-]+)/);
    try {
      const html = await deps.fetchText(u.toString());
      const id =
        html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]+)"/)?.[1] ??
        html.match(/"(?:channelId|externalId|browseId)":"(UC[\w-]{20,})"/)?.[1] ??
        html.match(/itemprop="(?:channelId|identifier)" content="(UC[\w-]+)"/)?.[1];
      if (id) return [{ kind: "feed", url: `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`, note: "YouTube channel" }];
    } catch {
      /* fall through */
    }
    if (user) return [{ kind: "feed", url: `https://www.youtube.com/feeds/videos.xml?user=${user[1]}`, note: "YouTube user (legacy)" }];
  }
  return null;
};

const reddit: Resolver = (u) => {
  if (!/(^|\.)reddit\.com$/.test(u.hostname)) return null;
  const path = u.pathname.replace(/\/$/, "");
  if (path.endsWith(".rss")) return [{ kind: "feed", url: `https://www.reddit.com${path}${u.search}` }];
  return [{ kind: "feed", url: `https://www.reddit.com${path || ""}/.rss${u.search}`, note: "Reddit" }];
};

const github: Resolver = (u) => {
  if (u.hostname !== "github.com") return null;
  const [owner, repo] = u.pathname.split("/").filter(Boolean);
  if (!owner) return null;
  if (u.pathname.endsWith(".atom")) return [{ kind: "feed", url: u.toString() }];
  if (!repo) return [{ kind: "feed", url: `https://github.com/${owner}.atom`, note: "GitHub user activity" }];
  return [
    { kind: "feed", url: `https://github.com/${owner}/${repo}/releases.atom`, note: "GitHub releases" },
    { kind: "feed", url: `https://github.com/${owner}/${repo}/tags.atom`, note: "GitHub tags" },
    { kind: "feed", url: `https://github.com/${owner}/${repo}/commits.atom`, note: "GitHub commits (default branch)" },
  ];
};

const bluesky: Resolver = (u) => {
  if (u.hostname !== "bsky.app") return null;
  const m = u.pathname.match(/^\/profile\/([^/]+)\/?$/);
  if (!m) return null;
  return [{ kind: "bluesky", url: `https://bsky.app/profile/${m[1]}`, config: { actor: m[1] }, note: "Bluesky profile (public API)" }];
};

const mastodon: Resolver = (u) => {
  const m = u.pathname.match(/^\/@([\w.-]+)\/?$/);
  if (m && !/(medium|tiktok|youtube|threads)\./.test(u.hostname)) {
    return [{ kind: "feed", url: `${u.origin}/@${m[1]}.rss`, note: "Fediverse profile (Mastodon RSS)" }];
  }
  const tag = u.pathname.match(/^\/tags\/([\w-]+)\/?$/);
  if (tag) return [{ kind: "feed", url: `${u.origin}/tags/${tag[1]}.rss`, note: "Fediverse hashtag" }];
  return null;
};

const telegram: Resolver = (u) => {
  if (u.hostname !== "t.me" && u.hostname !== "telegram.me") return null;
  const m = u.pathname.match(/^\/(?:s\/)?([\w]{4,})\/?$/);
  if (!m) return null;
  return [{ kind: "webpage", url: `https://t.me/s/${m[1]}`, config: { mode: "selectors", preset: "telegram" }, note: "Telegram public channel" }];
};

const applePodcasts: Resolver = async (u, deps) => {
  if (u.hostname !== "podcasts.apple.com") return null;
  const id = u.pathname.match(/id(\d+)/)?.[1];
  if (!id) return null;
  try {
    const json = JSON.parse(await deps.fetchText(`https://itunes.apple.com/lookup?id=${id}&entity=podcast`));
    const feed = json?.results?.[0]?.feedUrl;
    if (feed) return [{ kind: "feed", url: feed, title: json.results[0].collectionName, note: "Podcast" }];
  } catch {
    /* ignore */
  }
  return null;
};

const simpleHosts: Resolver = (u) => {
  const h = u.hostname;
  if (h === "news.ycombinator.com") return [{ kind: "feed", url: "https://news.ycombinator.com/rss", note: "Hacker News front page" }];
  if (h.endsWith(".substack.com") && !u.pathname.startsWith("/feed")) return [{ kind: "feed", url: `${u.origin}/feed`, note: "Substack" }];
  if (h.endsWith(".tumblr.com") && !u.pathname.startsWith("/rss")) return [{ kind: "feed", url: `${u.origin}/rss`, note: "Tumblr" }];
  if (h.endsWith(".blogspot.com") && !u.pathname.startsWith("/feeds")) return [{ kind: "feed", url: `${u.origin}/feeds/posts/default`, note: "Blogger" }];
  if (h === "medium.com") {
    const m = u.pathname.match(/^\/(@?[\w.-]+)\/?$/);
    if (m) return [{ kind: "feed", url: `https://medium.com/feed/${m[1]}`, note: "Medium" }];
  }
  if (h.endsWith(".medium.com") && u.pathname === "/") return [{ kind: "feed", url: `https://medium.com/feed/@${h.split(".")[0]}`, note: "Medium" }];
  return null;
};

/** Closed platforms: only via an operator-configured bridge (RSSHub / RSS-Bridge). */
const bridged: Resolver = (u, deps) => {
  const h = u.hostname.replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  const routes: Record<string, () => string | null> = {
    "twitter.com": () => (parts[0] ? `/twitter/user/${parts[0]}` : null),
    "x.com": () => (parts[0] ? `/twitter/user/${parts[0]}` : null),
    "instagram.com": () => (parts[0] ? `/picuki/profile/${parts[0]}` : null),
    "threads.net": () => (parts[0] ? `/threads/${parts[0].replace(/^@/, "")}` : null),
    "tiktok.com": () => (parts[0] ? `/tiktok/user/${parts[0]}` : null),
    "facebook.com": () => (parts[0] ? `/facebook/page/${parts[0]}` : null),
    "linkedin.com": () => null,
  };
  const route = routes[h];
  if (!route) return null;
  const path = route();
  if (deps.bridges.rsshub && path) {
    return [{ kind: "feed", url: `${deps.bridges.rsshub.replace(/\/$/, "")}${path}`, note: `${h} via RSSHub bridge` }];
  }
  if (deps.bridges.rssBridge) {
    return [{ kind: "feed", url: `${deps.bridges.rssBridge.replace(/\/$/, "")}/?action=display&format=Atom&url=${encodeURIComponent(u.toString())}&bridge=Detect`, note: `${h} via RSS-Bridge` }];
  }
  throw new Error(`${h} has no public feed API. Configure RSSHUB_URL or RSS_BRIDGE_URL to subscribe through a bridge.`);
};

const RESOLVERS: Resolver[] = [youtube, reddit, github, bluesky, telegram, applePodcasts, simpleHosts, bridged, mastodon];

/** Returns platform-specific options, or null when the URL should go through generic discovery. */
export async function resolvePlatform(input: string, deps: ResolverDeps): Promise<SourceOption[] | null> {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  for (const r of RESOLVERS) {
    const out = await r(u, deps);
    if (out && out.length) return out;
  }
  return null;
}
