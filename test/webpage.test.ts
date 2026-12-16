import { describe, expect, it } from "vitest";
import { autoExtract, detectChange, diffLines, extractWithSelectors, PRESETS } from "../src/ingest/webpage.js";
import { discoverFeeds } from "../src/ingest/discovery.js";
import { extractArticle } from "../src/normalize/readability.js";
import { resolvePlatform } from "../src/ingest/resolvers.js";

const listing = `<!doctype html><html><head><title>Blog</title></head><body>
<nav><a href="/about">About this wonderful site and team</a><a href="/contact">Contact the team about anything</a><a href="/jobs">Jobs at the company are open</a></nav>
<main>
  ${[1, 2, 3, 4]
    .map(
      (i) => `<article class="post"><h2 class="title"><a href="/posts/${i}">Post number ${i} has a descriptive headline</a></h2>
  <time datetime="2024-0${i}-01T00:00:00Z">Jan</time><p>Teaser text for post ${i}.</p><img src="/img/${i}.jpg"></article>`,
    )
    .join("\n")}
</main>
<footer><a href="/privacy">Privacy policy and terms of service</a></footer></body></html>`;

describe("web pages without feeds", () => {
  it("auto-detects the main article list", () => {
    const entries = autoExtract(listing, "https://blog.example/");
    expect(entries.map((e) => e.url)).toEqual([1, 2, 3, 4].map((i) => `https://blog.example/posts/${i}`));
    expect(entries[0].title).toBe("Post number 1 has a descriptive headline");
    expect(entries[0].published).toBe("2024-01-01T00:00:00Z");
    expect(entries[0].imageUrl).toBe("https://blog.example/img/1.jpg");
    expect(entries[0].text).toContain("Teaser text for post 1");
  });

  it("extracts with CSS selectors, including attribute specs", () => {
    const entries = extractWithSelectors(listing, "https://blog.example/", { item: "article.post", title: "h2", link: "h2 a@href", date: "time@datetime", content: "p" });
    expect(entries).toHaveLength(4);
    expect(entries[2]).toMatchObject({ url: "https://blog.example/posts/3", published: "2024-03-01T00:00:00Z", contentHtml: "Teaser text for post 3." });
  });

  it("supports the Telegram preset", () => {
    const html = `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message_owner_name">Chan</div>
      <div class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn.t.me/p.jpg')"></div>
      <div class="tgme_widget_message_text">Breaking: something happened</div>
      <a class="tgme_widget_message_date" href="https://t.me/chan/5"><time datetime="2024-02-02T10:00:00+00:00">10:00</time></a></div>`;
    const [e] = extractWithSelectors(html, "https://t.me/s/chan", PRESETS.telegram);
    expect(e).toMatchObject({ url: "https://t.me/chan/5", imageUrl: "https://cdn.t.me/p.jpg", author: "Chan" });
    expect(e.title).toContain("Breaking");
  });

  it("detects text changes with ignore patterns and thresholds", () => {
    const v1 = `<html><body><div id="price">Price: $10</div><p>Updated 10:01</p></body></html>`;
    const v2 = `<html><body><div id="price">Price: $12</div><p>Updated 10:05</p></body></html>`;
    const cfg = { mode: "change" as const, ignore: ["Updated \\d+:\\d+"] };
    const first = detectChange(v1, "https://shop.example/", {}, cfg);
    expect(first.entry).toBeUndefined();
    const timestampOnly = detectChange(v1.replace("10:01", "10:09"), "https://shop.example/", first.state, cfg);
    expect(timestampOnly.entry).toBeUndefined();
    const changed = detectChange(v2, "https://shop.example/", first.state, cfg);
    expect(changed.entry?.kind).toBe("change");
    expect(changed.entry?.contentHtml).toContain("<ins>Price: $12</ins>");
    expect(changed.entry?.contentHtml).toContain("<del>Price: $10</del>");
    const scoped = detectChange(v2, "https://shop.example/", first.state, { ...cfg, changeSelector: "#nothing" });
    expect(scoped.entry).toBeDefined(); // selector change alters baseline text
  });

  it("diffs lines with LCS", () => {
    expect(diffLines(["a", "b", "c"], ["a", "x", "c"])).toEqual([
      { op: "same", text: "a" },
      { op: "del", text: "b" },
      { op: "add", text: "x" },
      { op: "same", text: "c" },
    ]);
  });
});

describe("discovery and resolvers", () => {
  it("finds advertised feeds and prefers main over comment feeds", () => {
    const html = `<head><link rel="alternate" type="application/rss+xml" title="Comments" href="/comments/feed"><link rel="alternate" type="application/atom+xml" title="Posts" href="/feed.atom"><link rel="alternate" type="application/json+oembed" href="/oembed"></head>`;
    expect(discoverFeeds(html, "https://site.example/blog/").map((f) => f.url)).toEqual(["https://site.example/feed.atom", "https://site.example/comments/feed"]);
  });

  const deps = { fetchText: async () => '<link rel="canonical" href="https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv">', bridges: {} };
  it.each([
    ["https://www.youtube.com/@someone", "https://www.youtube.com/feeds/videos.xml?channel_id=UCabcdefghijklmnopqrstuv"],
    ["https://www.youtube.com/playlist?list=PL123", "https://www.youtube.com/feeds/videos.xml?playlist_id=PL123"],
    ["https://www.reddit.com/r/selfhosted/", "https://www.reddit.com/r/selfhosted/.rss"],
    ["https://github.com/nodejs/node", "https://github.com/nodejs/node/releases.atom"],
    ["https://mastodon.social/@Gargron", "https://mastodon.social/@Gargron.rss"],
    ["https://t.me/durov", "https://t.me/s/durov"],
    ["https://news.ycombinator.com/", "https://news.ycombinator.com/rss"],
    ["https://someone.substack.com/", "https://someone.substack.com/feed"],
    ["https://medium.com/@writer", "https://medium.com/feed/@writer"],
  ])("resolves %s", async (input, expected) => {
    const opts = await resolvePlatform(input, deps);
    expect(opts?.[0].url).toBe(expected);
  });
  it("routes closed platforms through a configured bridge, or explains", async () => {
    await expect(resolvePlatform("https://x.com/someone", deps)).rejects.toThrow(/RSSHUB_URL/);
    const opts = await resolvePlatform("https://x.com/someone", { ...deps, bridges: { rsshub: "https://rsshub.local" } });
    expect(opts?.[0].url).toBe("https://rsshub.local/twitter/user/someone");
  });
  it("maps Bluesky profiles to the public API adapter", async () => {
    const opts = await resolvePlatform("https://bsky.app/profile/alice.bsky.social", deps);
    expect(opts?.[0]).toMatchObject({ kind: "bluesky", config: { actor: "alice.bsky.social" } });
  });
});

describe("readability", () => {
  it("extracts the main article and sanitizes it", () => {
    const para = "This is a long paragraph of article text that readability should keep because it has plenty of words in it. ".repeat(6);
    const html = `<html lang="en"><head><title>Article title</title><meta property="og:image" content="/og.jpg"></head><body>
      <nav>menu menu menu</nav><article><h1>Article title</h1><p>${para}</p><p>${para}<script>evil()</script></p><img src="/fig.png"></article><aside>ads ads</aside></body></html>`;
    const a = extractArticle(html, "https://site.example/a")!;
    expect(a.text).toContain("long paragraph");
    expect(a.html).not.toContain("script");
    expect(a.meta.image).toBe("https://site.example/og.jpg");
  });
});
