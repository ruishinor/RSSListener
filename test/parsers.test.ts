import { describe, expect, it } from "vitest";
import { detectFormat, parseDuration, parseFeed, NotAFeedError } from "../src/ingest/parsers/index.js";
import { decodeBody } from "../src/ingest/fetch.js";
import { normalizeEntry } from "../src/normalize/normalizer.js";

describe("format detection", () => {
  it("sniffs formats regardless of content type", () => {
    expect(detectFormat(`<?xml version="1.0"?><rss version="2.0"><channel/></rss>`)).toBe("rss");
    expect(detectFormat(`<?xml version="1.0"?>\n<!-- c --><feed xmlns="http://www.w3.org/2005/Atom"></feed>`)).toBe("atom");
    expect(detectFormat(`<rdf:RDF xmlns:rdf="x"><channel/></rdf:RDF>`)).toBe("rdf");
    expect(detectFormat(`{"version":"https://jsonfeed.org/version/1.1","items":[]}`)).toBe("json");
    expect(detectFormat(`<!doctype html><html><head></head></html>`)).toBe("html");
    expect(detectFormat(`Warning: PHP notice\n<rss version="2.0"><channel></channel></rss>`)).toBe("rss");
  });
  it("throws NotAFeedError for HTML", () => {
    expect(() => parseFeed("<html><body>hi</body></html>")).toThrow(NotAFeedError);
  });
});

describe("RSS 2.0", () => {
  const xml = `<?xml version="1.0"?>
  <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/"
       xmlns:atom="http://www.w3.org/2005/Atom" xmlns:sy="http://purl.org/rss/1.0/modules/syndication/" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Example &amp; Co</title><link>https://example.com/</link><language>en-us</language><ttl>60</ttl>
    <sy:updatePeriod>hourly</sy:updatePeriod><sy:updateFrequency>2</sy:updateFrequency>
    <atom:link rel="hub" href="https://pubsubhubbub.appspot.com/"/>
    <atom:link rel="self" href="https://example.com/feed"/>
    <item>
      <title>Hello &lt;em&gt;world&lt;/em&gt;</title>
      <link>https://example.com/hello</link>
      <guid isPermaLink="false">post-1</guid>
      <dc:creator>Jane Doe</dc:creator>
      <pubDate>Wed, 02 Oct 2024 13:00:00 +0200</pubDate>
      <description>Short summary</description>
      <content:encoded><![CDATA[<p>Full <b>content</b></p>]]></content:encoded>
      <category>news</category><category>tech</category>
      <media:thumbnail url="https://example.com/t.jpg"/>
    </item>
    <item>
      <guid>https://example.com/no-link</guid>
      <description><p>Raw <b>unescaped</b> markup &amp; stuff</p></description>
    </item>
  </channel></rss>`;
  const feed = parseFeed(xml);
  it("parses channel metadata and push hubs", () => {
    expect(feed.format).toBe("rss");
    expect(feed.title).toBe("Example & Co");
    expect(feed.siteUrl).toBe("https://example.com/");
    expect(feed.hubs).toEqual(["https://pubsubhubbub.appspot.com/"]);
    expect(feed.selfUrl).toBe("https://example.com/feed");
    expect(feed.ttlMinutes).toBe(60);
    expect(feed.updatePeriodSeconds).toBe(1800);
  });
  it("parses items with content:encoded, dc:creator, categories, media", () => {
    const e = feed.entries[0];
    expect(e.guid).toBe("post-1");
    expect(e.url).toBe("https://example.com/hello");
    expect(e.contentHtml).toContain("<b>content</b>");
    expect(e.summaryHtml).toBe("Short summary");
    expect(e.author).toBe("Jane Doe");
    expect(e.categories).toEqual(["news", "tech"]);
    expect(e.imageUrl).toBe("https://example.com/t.jpg");
  });
  it("tolerates unescaped HTML and uses permalink guid as link", () => {
    const e = feed.entries[1];
    expect(e.url).toBe("https://example.com/no-link");
    expect(e.contentHtml).toContain("<b>unescaped</b>");
  });
  it("normalizes into the unified item", () => {
    const item = normalizeEntry(feed.entries[0], { sourceKind: "feed", fetchedAt: Date.now(), feedLang: feed.lang })!;
    expect(item.title).toBe("Hello world");
    expect(item.lang).toBe("en");
    expect(item.publishedAt).toBe(Date.parse("2024-10-02T11:00:00Z"));
    expect(item.summary).toBe("Short summary");
    expect(item.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("podcasts", () => {
  const xml = `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel><title>Pod</title><itunes:author>Host</itunes:author><itunes:image href="https://p.example/cover.jpg"/>
  <item><title>Ep 1</title><guid>ep1</guid><enclosure url="https://p.example/ep1.mp3" length="1234" type="audio/mpeg"/>
  <itunes:duration>1:02:03</itunes:duration><podcast:transcript url="https://p.example/ep1.vtt" type="text/vtt"/></item>
  </channel></rss>`;
  it("extracts enclosures, duration and transcripts", () => {
    const f = parseFeed(xml);
    expect(f.podcast).toBe(true);
    const e = f.entries[0];
    expect(e.enclosures?.[0]).toMatchObject({ url: "https://p.example/ep1.mp3", type: "audio/mpeg", length: 1234, duration: 3723 });
    expect(e.meta?.transcripts).toEqual([{ url: "https://p.example/ep1.vtt", type: "text/vtt", lang: undefined }]);
    const item = normalizeEntry(e, { sourceKind: "feed", fetchedAt: Date.now() })!;
    expect(item.kind).toBe("podcast");
  });
  it("parses durations", () => {
    expect(parseDuration("3723")).toBe(3723);
    expect(parseDuration("62:03")).toBe(3723);
    expect(parseDuration("bogus")).toBeUndefined();
  });
});

describe("Atom", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xml:lang="de">
    <title type="text">Atom &lt;Feed&gt;</title>
    <link rel="alternate" href="https://atom.example/"/><link rel="hub" href="https://hub.example/"/>
    <author><name>Feed Author</name></author>
    <entry>
      <id>urn:uuid:1</id><title type="html">A &amp;amp; B</title>
      <link rel="alternate" type="text/html" href="/posts/1"/>
      <updated>2024-05-01T10:00:00Z</updated>
      <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>XHTML <a href="rel">body</a></p></div></content>
    </entry>
    <entry>
      <id>yt:video:abc123</id><yt:videoId>abc123</yt:videoId><title>Video</title>
      <link rel="alternate" href="https://www.youtube.com/watch?v=abc123"/>
      <published>2024-05-02T10:00:00+00:00</published>
      <media:group><media:title>Video</media:title><media:thumbnail url="https://i.ytimg.com/vi/abc123/hq.jpg"/><media:description>Line one</media:description>
      <media:community><media:statistics views="42"/></media:community></media:group>
    </entry>
  </feed>`;
  const feed = parseFeed(xml);
  it("parses xhtml content, inherited author and relative links", () => {
    const e = feed.entries[0];
    expect(feed.title).toBe("Atom <Feed>");
    expect(feed.hubs).toEqual(["https://hub.example/"]);
    expect(e.author).toBe("Feed Author");
    expect(e.contentHtml).toContain("<p>XHTML");
    const item = normalizeEntry(e, { sourceKind: "feed", fetchedAt: Date.now(), feedUrl: "https://atom.example/feed.xml" })!;
    expect(item.url).toBe("https://atom.example/posts/1");
    expect(item.html).toContain('href="https://atom.example/posts/rel"');
    expect(item.title).toBe("A & B");
    expect(item.lang).toBe("de");
  });
  it("turns YouTube entries into privacy-friendly video items", () => {
    const item = normalizeEntry(feed.entries[1], { sourceKind: "feed", fetchedAt: Date.now() })!;
    expect(item.kind).toBe("video");
    expect(item.html).toContain("https://www.youtube-nocookie.com/embed/abc123");
    expect(item.imageUrl).toBe("https://i.ytimg.com/vi/abc123/hq.jpg");
    expect(item.meta.views).toBe(42);
  });
});

describe("RSS 1.0 (RDF) and JSON Feed", () => {
  it("parses RDF items outside the channel", () => {
    const f = parseFeed(`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <channel rdf:about="x"><title>RDF</title><link>https://rdf.example/</link></channel>
      <item rdf:about="https://rdf.example/1"><title>One</title><link>https://rdf.example/1</link><dc:date>2024-01-01T00:00:00Z</dc:date></item>
    </rdf:RDF>`);
    expect(f.format).toBe("rdf");
    expect(f.entries).toHaveLength(1);
    expect(f.entries[0].guid).toBe("https://rdf.example/1");
  });
  it("parses JSON Feed 1.1 with attachments", () => {
    const f = parseFeed(
      JSON.stringify({
        version: "https://jsonfeed.org/version/1.1",
        title: "JF",
        hubs: [{ type: "WebSub", url: "https://hub/" }],
        items: [{ id: 1, url: "https://jf/1", content_text: "Plain text https://x.example/y", date_published: "2024-01-01T00:00:00Z", attachments: [{ url: "https://jf/a.mp3", mime_type: "audio/mpeg" }] }],
      }),
    );
    expect(f.hubs).toEqual(["https://hub/"]);
    const item = normalizeEntry(f.entries[0], { sourceKind: "feed", fetchedAt: Date.now() })!;
    expect(item.guid).toBe("1");
    expect(item.html).toContain('<a href="https://x.example/y"');
    expect(item.kind).toBe("podcast");
  });
});

describe("encoding", () => {
  it("honors the XML declaration and falls back to windows-1252", () => {
    const latin = Buffer.from(`<?xml version="1.0" encoding="ISO-8859-1"?><rss><channel><title>Caf\xe9</title></channel></rss>`, "latin1");
    expect(decodeBody(latin)).toContain("Café");
    const undeclared = Buffer.from("<rss><channel><title>na\xefve</title></channel></rss>", "latin1");
    expect(decodeBody(undeclared)).toContain("naïve");
    expect(decodeBody(Buffer.from("﻿<rss/>", "utf8"))).toBe("<rss/>");
  });
});
