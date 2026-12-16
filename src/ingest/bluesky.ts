import type { ParsedFeed, RawEntry } from "../core/types.js";
import { textToHtml } from "../normalize/normalizer.js";

/** Bluesky adapter using the unauthenticated public AppView API. */
export const BSKY_API = "https://public.api.bsky.app/xrpc";

export function bskyFeedUrl(actor: string, limit = 30): string {
  return `${BSKY_API}/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(actor)}&limit=${limit}&filter=posts_no_replies`;
}
export function bskyProfileUrl(actor: string): string {
  return `${BSKY_API}/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`;
}

/** Apply facets (byte ranges in UTF-8) to turn link facets into anchors. */
function richText(text: string, facets: any[] | undefined): string {
  if (!facets?.length) return textToHtml(text);
  const bytes = Buffer.from(text, "utf8");
  const sorted = [...facets].sort((a, b) => a.index.byteStart - b.index.byteStart);
  let out = "";
  let pos = 0;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  for (const f of sorted) {
    const { byteStart, byteEnd } = f.index ?? {};
    if (byteStart < pos || byteEnd > bytes.length) continue;
    out += esc(bytes.subarray(pos, byteStart).toString("utf8"));
    const label = esc(bytes.subarray(byteStart, byteEnd).toString("utf8"));
    const feat = f.features?.[0];
    if (feat?.$type === "app.bsky.richtext.facet#link") out += `<a href="${esc(feat.uri)}">${label}</a>`;
    else if (feat?.$type === "app.bsky.richtext.facet#mention") out += `<a href="https://bsky.app/profile/${esc(feat.did)}">${label}</a>`;
    else if (feat?.$type === "app.bsky.richtext.facet#tag") out += `<a href="https://bsky.app/hashtag/${encodeURIComponent(feat.tag)}">${label}</a>`;
    else out += label;
    pos = byteEnd;
  }
  out += esc(bytes.subarray(pos).toString("utf8"));
  return out
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

function embedHtml(embed: any): { html: string; image?: string } {
  if (!embed) return { html: "" };
  const t = embed.$type as string;
  if (t?.startsWith("app.bsky.embed.images")) {
    const imgs = (embed.images ?? []) as any[];
    return {
      html: imgs.map((i) => `<figure><img src="${i.fullsize}" alt="${(i.alt ?? "").replace(/"/g, "&quot;")}"></figure>`).join(""),
      image: imgs[0]?.thumb,
    };
  }
  if (t?.startsWith("app.bsky.embed.external")) {
    const e = embed.external ?? {};
    return {
      html: `<blockquote><p><a href="${e.uri}">${(e.title ?? e.uri ?? "").replace(/</g, "&lt;")}</a></p><p>${(e.description ?? "").replace(/</g, "&lt;")}</p></blockquote>`,
      image: e.thumb,
    };
  }
  if (t?.startsWith("app.bsky.embed.recordWithMedia")) {
    return embedHtml(embed.media);
  }
  if (t?.startsWith("app.bsky.embed.record")) {
    const r = embed.record ?? {};
    const text = r.value?.text ?? "";
    const author = r.author?.handle ?? "";
    return { html: text ? `<blockquote><p>${text.replace(/</g, "&lt;")}</p><footer>@${author}</footer></blockquote>` : "" };
  }
  if (t?.startsWith("app.bsky.embed.video")) {
    return { html: embed.thumbnail ? `<p><img src="${embed.thumbnail}" alt="video"></p>` : "", image: embed.thumbnail };
  }
  return { html: "" };
}

export function parseBlueskyFeed(json: any, profile?: any): ParsedFeed {
  const entries: RawEntry[] = [];
  for (const item of json?.feed ?? []) {
    const post = item.post;
    if (!post?.record) continue;
    const isRepost = item.reason?.$type === "app.bsky.feed.defs#reasonRepost";
    const rkey = String(post.uri).split("/").pop();
    const handle = post.author?.handle ?? post.author?.did;
    const emb = embedHtml(post.embed);
    const body = richText(post.record.text ?? "", post.record.facets) + emb.html;
    entries.push({
      guid: post.uri,
      url: `https://bsky.app/profile/${handle}/post/${rkey}`,
      title: undefined,
      contentHtml: (isRepost ? `<p><em>Reposted from @${handle}</em></p>` : "") + body,
      author: post.author?.displayName || handle,
      published: post.record.createdAt ?? post.indexedAt,
      imageUrl: emb.image,
      lang: post.record.langs?.[0],
      kind: "post",
      meta: { likes: post.likeCount, reposts: post.repostCount, replies: post.replyCount, repost: isRepost || undefined },
    });
  }
  return {
    format: "adapter",
    title: profile ? `${profile.displayName || profile.handle} (Bluesky)` : undefined,
    siteUrl: profile ? `https://bsky.app/profile/${profile.handle}` : undefined,
    description: profile?.description,
    iconUrl: profile?.avatar,
    hubs: [],
    entries,
  };
}
