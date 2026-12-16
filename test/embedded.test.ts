import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractEmbedded } from "../src/ingest/embedded.js";
import { browserAvailable } from "../src/ingest/browser.js";
import { chooseEntries } from "../src/sources.js";
import type { App } from "../src/app.js";
import { fixtureServer, makeApp, type Fixture } from "./helpers.js";

const ld = (x: unknown) => `<script type="application/ld+json">${JSON.stringify(x)}</script>`;

const listPage = `<!doctype html><html><head><title>News</title>${ld({
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "WebPage", "@id": "https://news.example/", name: "News" },
    {
      "@type": "ItemList",
      itemListElement: [1, 2, 3].map((i) => ({
        "@type": "ListItem",
        position: i,
        item: { "@type": "NewsArticle", headline: `Story ${i} about the city budget`, url: `/story/${i}`, datePublished: `2026-12-0${i}T08:00:00Z`, author: { "@type": "Person", name: "Ana Lima" }, image: [`https://img.example/${i}.jpg`] },
      })),
    },
  ],
})}</head><body><div id="app"></div><script src="/bundle.js"></script></body></html>`;

describe("structured data in pages", () => {
  it("reads article lists from JSON-LD, newest first, with dates, authors and images", () => {
    const d = extractEmbedded(listPage, "https://news.example/");
    expect(d.sources).toEqual(["json-ld"]);
    expect(d.entries.map((e) => e.url)).toEqual([3, 2, 1].map((i) => `https://news.example/story/${i}`));
    expect(d.entries[0]).toMatchObject({ title: "Story 3 about the city budget", author: "Ana Lima", imageUrl: "https://img.example/3.jpg", published: "2026-12-03T08:00:00Z" });
  });

  it("turns product, job and event data into facts for change alerts", () => {
    const html = ld({
      "@context": "https://schema.org",
      "@type": "Product",
      name: "Trail shoe",
      url: "https://shop.example/shoe",
      offers: { "@type": "Offer", price: 89.5, priceCurrency: "EUR", availability: "https://schema.org/OutOfStock" },
      aggregateRating: { ratingValue: 4.6, reviewCount: 120 },
    });
    const d = extractEmbedded(html, "https://shop.example/shoe");
    expect(d.entries).toEqual([]);
    expect(d.facts).toEqual(["Trail shoe · Price: 89.5 EUR · Availability: Out Of Stock · Rating: 4.6 (120 reviews)"]);

    const job = extractEmbedded(
      ld({ "@type": "JobPosting", title: "Data engineer", validThrough: "2027-01-31", baseSalary: { currency: "NOK", value: { minValue: 700000, maxValue: 900000, unitText: "YEAR" } }, jobLocation: { address: { addressLocality: "Oslo" } } }),
      "https://jobs.example/1",
    );
    expect(job.facts[0]).toBe("Data engineer · Salary: 700000–900000 NOK per year · Place: Oslo · Open until: 2027-01-31");
  });

  it("finds article lists in Next.js page data when there is no JSON-LD", () => {
    const next = {
      props: {
        pageProps: {
          nav: [{ title: "Home", href: "/" }],
          feed: {
            items: [1, 2, 3, 4].map((i) => ({ id: i, title: `Release notes for version ${i}.0`, path: `/blog/v${i}`, publishedAt: `2026-11-1${i}T00:00:00Z`, excerpt: `What changed in ${i}.0` })),
          },
        },
      },
    };
    const html = `<html><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(next)}</script></body></html>`;
    const d = extractEmbedded(html, "https://app.example/blog");
    expect(d.sources).toEqual(["next"]);
    expect(d.entries).toHaveLength(4);
    expect(d.entries[0]).toMatchObject({ url: "https://app.example/blog/v4", title: "Release notes for version 4.0", text: "What changed in 4.0" });
  });

  it("ignores broken JSON, the page's own article and bare slugs", () => {
    const html = `<script type="application/ld+json">{ not json</script>${ld({ "@type": "Article", headline: "This very page", url: "https://a.example/post" })}
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ posts: [1, 2, 3].map((i) => ({ title: `A long enough title ${i}`, slug: `p${i}` })) })}</script>`;
    expect(extractEmbedded(html, "https://a.example/post").entries).toEqual([]);
  });

  it("prefers structured data unless it is much shorter than the visible list", () => {
    const page = [1, 2, 3, 4].map((i) => ({ url: `https://x/${i}`, title: `T${i}` }));
    const data = [1, 2, 3].map((i) => ({ url: `https://x/${i}`, title: `D${i}`, published: "2026-01-01" }));
    expect(chooseEntries(page, data)).toBe(data);
    const many = [...page, ...[5, 6, 7, 8].map((i) => ({ url: `https://x/${i}`, title: `T${i}` }))];
    const merged = chooseEntries(many, data);
    expect(merged).toHaveLength(8);
    expect(merged[0]).toMatchObject({ title: "T1", published: "2026-01-01" });
  });
});

describe("structured data before the browser", () => {
  let site: Fixture;
  let app: App;
  beforeAll(async () => {
    site = await fixtureServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/shop" ? ld({ "@type": "Product", name: "Lamp", offers: { price: 20, priceCurrency: "EUR" } }) : listPage.replaceAll("https://news.example", ""));
    });
    app = makeApp({ BROWSER_RENDERING: "true" });
  });
  afterAll(async () => {
    await app.stop();
    await site.close();
  });

  it.runIf(browserAvailable())("skips the headless browser when the page's data is enough", async () => {
    const src = app.sources.findOrCreate("webpage", `${site.url}/news`, { mode: "auto", render: "browser" });
    await app.sources.fetch(src.id);
    const row = app.db.get<{ state: string }>("SELECT state FROM sources WHERE id=?", src.id)!;
    expect(JSON.parse(row.state).renderedWith).toBe("embedded-data");
    expect(app.db.get<{ n: number }>("SELECT COUNT(*) n FROM items WHERE source_id=?", src.id)!.n).toBe(3);

    const shop = app.sources.findOrCreate("webpage", `${site.url}/shop`, { mode: "change", render: "browser" });
    await app.sources.fetch(shop.id);
    const st = JSON.parse(app.db.get<{ state: string }>("SELECT state FROM sources WHERE id=?", shop.id)!.state);
    expect(st.renderedWith).toBe("embedded-data");
    expect(st.change.text).toContain("Lamp · Price: 20 EUR");
  });
});
