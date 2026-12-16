import { describe, expect, it } from "vitest";
import { sanitizeHtml, rewriteMediaUrls, isTrackerUrl } from "../src/normalize/sanitize.js";
import { canonicalUrl, stripTracking } from "../src/normalize/urls.js";
import { parseDate } from "../src/normalize/dates.js";
import { cleanTitle, detectLanguage, htmlToText, tokenize } from "../src/normalize/text.js";

describe("sanitizer", () => {
  const base = "https://site.example/post/1";
  const s = (html: string) => sanitizeHtml(html, { base }).html;

  it("removes scripts, handlers, styles, javascript: URLs and forms", () => {
    const out = s(`<p onclick="x()" style="color:red" class="c">Hi<script>alert(1)</script></p>
      <a href="javascript:alert(1)">bad</a><form><input name=a></form><style>p{}</style>
      <img src=x onerror=alert(1)><svg><script>1</script></svg><iframe src="https://evil.example/"></iframe>
      <a href="JaVaScRiPt:alert(1)">x</a><a href="data:text/html,<script>">y</a><object data="x"></object>`);
    expect(out).not.toMatch(/script|onclick|onerror|style=|javascript:|<form|<input|<svg|<object|class=|data:text/i);
    expect(out).toContain("<p>Hi</p>");
    expect(out).toContain('href="https://evil.example/"'); // non-allowlisted iframe → plain link
  });

  it("absolutizes URLs, adds safe link attributes and strips tracking params", () => {
    const out = s(`<a href="../x?utm_source=rss&id=3#frag">l</a><img src="/i.png" srcset="/a.png 1x, /b.png 2x">`);
    expect(out).toContain('href="https://site.example/x?id=3#frag"');
    expect(out).toContain('rel="noopener noreferrer nofollow"');
    expect(out).toContain('src="https://site.example/i.png"');
    expect(out).toContain('srcset="https://site.example/a.png 1x, https://site.example/b.png 2x"');
  });

  it("strips tracking pixels and known trackers", () => {
    const r = sanitizeHtml(`<p>t</p><img src="https://x.example/a.gif" width="1" height="1">
      <img src="http://feeds.feedburner.com/~r/foo/~4/bar"><img src="https://stats.wordpress.com/b.gif?x=1">
      <img src="https://news.example/photo.jpg" width="600">`);
    expect(r.trackersRemoved).toBe(3);
    expect(r.html).toContain("photo.jpg");
    expect(isTrackerUrl("https://list-manage.com/track/open.php?u=1")).toBe(true);
    expect(isTrackerUrl("https://cdn.example/open/source.png")).toBe(false);
  });

  it("un-lazies images", () => {
    const out = s(`<img src="data:image/gif;base64,R0lGOD" data-src="/real.jpg"><img data-lazy-src="https://cdn/x.jpg">`);
    expect(out).toContain('src="https://site.example/real.jpg"');
    expect(out).toContain('src="https://cdn/x.jpg"');
  });

  it("allowlists embeds and rewrites YouTube to youtube-nocookie", () => {
    const out = s(`<iframe src="https://www.youtube.com/embed/abc?rel=0" width="560"></iframe>`);
    expect(out).toContain('src="https://www.youtube-nocookie.com/embed/abc?rel=0"');
    expect(out).toContain("sandbox=");
    expect(out).toContain('referrerpolicy="no-referrer"');
  });

  it("forces controls/preload=none on media and drops empty blocks", () => {
    const out = s(`<audio src="/a.mp3" autoplay></audio><p> </p><div><span></span></div>`);
    expect(out).toBe('<audio src="https://site.example/a.mp3" controls preload="none"></audio>');
  });

  it("rewrites media URLs for the privacy proxy at render time", () => {
    const html = s(`<p><img src="https://cdn.example/a.jpg" srcset="https://cdn.example/a2.jpg 2x"><a href="https://x">x</a></p>`);
    const out = rewriteMediaUrls(html, (u) => `/media/${encodeURIComponent(u)}`);
    expect(out).toContain('src="/media/https%3A%2F%2Fcdn.example%2Fa.jpg"');
    expect(out).toContain("/media/https%3A%2F%2Fcdn.example%2Fa2.jpg 2x");
    expect(out).toContain('href="https://x/"');
  });
});

describe("URLs", () => {
  it("strips tracking parameters but keeps meaningful ones", () => {
    expect(stripTracking("https://a.example/p?id=1&utm_source=x&fbclid=y&gclid=z")).toBe("https://a.example/p?id=1");
    expect(stripTracking("https://a.example/p#xtor=RSS-1")).toBe("https://a.example/p");
  });
  it("canonicalizes variants of the same article", () => {
    const c = canonicalUrl("https://www.news.example/story/1/?utm_campaign=a");
    expect(canonicalUrl("http://news.example/story/1")).toBe(c);
    expect(canonicalUrl("https://m.news.example/story/1/amp")).toBe(c);
    expect(canonicalUrl("https://news.example/story/1?b=2&a=1")).toBe("https://news.example/story/1?a=1&b=2");
  });
});

describe("dates", () => {
  it.each([
    ["Wed, 02 Oct 2024 13:00:00 GMT", "2024-10-02T13:00:00Z"],
    ["Wed, 02 Oct 2024 13:00:00 +0200", "2024-10-02T11:00:00Z"],
    ["02 Oct 2024 13:00:00 EST", "2024-10-02T18:00:00Z"],
    ["Wednesday, 2 October 2024 13:00:00 GMT", "2024-10-02T13:00:00Z"],
    ["2024-10-02 13:00:00", "2024-10-02T13:00:00Z"],
    ["2024-10-02T13:00:00.123+02:00", "2024-10-02T11:00:00Z"],
    ["2024-10-02", "2024-10-02T00:00:00Z"],
    ["Mi, 02 Okt 2024 13:00:00 +0000", "2024-10-02T13:00:00Z"],
    ["1727874000", "2024-10-02T13:00:00Z"],
  ])("parses %s", (input, iso) => {
    expect(Math.round((parseDate(input) ?? 0) / 1000)).toBe(Math.round(Date.parse(iso) / 1000));
  });
  it("returns undefined for garbage", () => {
    expect(parseDate("not a date")).toBeUndefined();
  });
});

describe("text", () => {
  it("decodes double-encoded titles", () => {
    expect(cleanTitle("Tom &amp;amp; Jerry &lt;b&gt;now&lt;/b&gt;")).toBe("Tom & Jerry now");
  });
  it("tokenizes like FTS5 unicode61 remove_diacritics", () => {
    expect(tokenize("Café-Crème, naïve RÉSUMÉ 2024!")).toEqual(["cafe", "creme", "naive", "resume", "2024"]);
  });
  it("converts HTML to text with paragraph breaks", () => {
    expect(htmlToText("<p>One</p><p>Two <b>bold</b></p><script>x</script>")).toBe("One\n\nTwo bold");
  });
  it("detects languages", () => {
    expect(detectLanguage("The quick brown fox jumps over the lazy dog and it is not happy with the result of this.")).toBe("en");
    expect(detectLanguage("Der schnelle braune Fuchs springt über den faulen Hund und das ist nicht gut für die Katze.")).toBe("de");
    expect(detectLanguage("Le renard brun rapide saute par-dessus le chien paresseux et les autres sont dans la maison pour une fois.")).toBe("fr");
    expect(detectLanguage("東京で新しい技術の展示会が開かれました。多くの人が訪れています。")).toBe("ja");
    expect(detectLanguage("Привет, как дела? Сегодня хорошая погода в Москве и все гуляют.")).toBe("ru");
  });
});
