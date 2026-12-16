import { afterAll, describe, expect, it } from "vitest";
import { bands, fromHex, hamming, shingles, simhash } from "../src/dedup/simhash.js";
import { fingerprint } from "../src/dedup/dedup.js";
import { parseQuery, QueryError } from "../src/query/ast.js";
import { evaluate, ItemTokens, type EvalItem } from "../src/query/evaluate.js";
import { anchors, Percolator } from "../src/query/percolator.js";
import { tokenize } from "../src/normalize/text.js";
import { computeSchedule } from "../src/ingest/scheduler.js";
import { isAllowed, parseRobots } from "../src/ingest/robots.js";
import { LOREM, makeApp } from "./helpers.js";

describe("simhash", () => {
  it("is stable and near for small edits, far for different texts", () => {
    const a = LOREM("story-a", 200);
    const edited = a.replace("government", "administration");
    const b = LOREM("story-b", 200);
    const ha = fromHex(fingerprint("Title", a));
    expect(hamming(ha, fromHex(fingerprint("Title", a)))).toBe(0);
    expect(hamming(ha, fromHex(fingerprint("Title", edited)))).toBeLessThanOrEqual(3);
    expect(hamming(ha, fromHex(fingerprint("Other", b)))).toBeGreaterThan(10);
  });
  it("bands guarantee candidate recall within distance 3 (pigeonhole)", () => {
    const h = simhash(shingles(tokenize(LOREM("x", 150))));
    for (const bit of [0, 17, 40]) {
      const flipped = { ...h };
      if (bit < 32) flipped.lo = (flipped.lo ^ (1 << bit)) >>> 0;
      else flipped.hi = (flipped.hi ^ (1 << (bit - 32))) >>> 0;
      const b1 = bands(h),
        b2 = bands(flipped);
      expect(b1.filter((x, i) => x === b2[i]).length).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("dedup through the pipeline", () => {
  const app = makeApp();
  afterAll(() => app.stop());
  const u1 = app.users.create("d1@example.com", "password123");
  const wire = app.sources.findOrCreate("feed", "https://wire.example/feed");
  const paper = app.sources.findOrCreate("feed", "https://paper.example/feed");
  const other = app.sources.findOrCreate("feed", "https://other.example/feed");
  for (const s of [wire, paper, other]) app.db.run("INSERT INTO subscriptions(user_id, source_id, created_at) VALUES (?,?,?)", u1.id, s.id, Date.now());

  const body = LOREM("syndicated", 220);
  it("collapses syndicated copies and hides them from users who already have the story", () => {
    app.pipeline.ingest(wire, [{ guid: "w1", url: "https://wire.example/1", title: "Energy prices to rise", contentHtml: `<p>${body}</p>` }], { via: "poll" });
    const s = app.pipeline.ingest(paper, [{ guid: "p1", url: "https://paper.example/energy", title: "Energy prices to rise", contentHtml: `<p>${body}</p><p>Copyright Paper.</p>` }], { via: "poll" });
    expect(s.duplicates).toBe(1);
    const visible = app.items.list(u1.id, {}).items;
    expect(visible).toHaveLength(1);
    const hidden = app.items.list(u1.id, { query: "is:dup" }).items;
    expect(hidden).toHaveLength(1);
    expect(hidden[0].hiddenReason).toMatch(/^duplicate:(same-content|near-duplicate)/);
  });

  it("catches the same article behind tracking/AMP URL variants", () => {
    app.pipeline.ingest(other, [{ guid: "o1", url: "https://wire.example/1/amp?utm_source=x", title: "Different title entirely", contentHtml: "<p>short</p>" }], { via: "poll" });
    const row = app.db.get<{ dedup_reason: string }>("SELECT dedup_reason FROM items WHERE guid='o1'");
    expect(row?.dedup_reason).toBe("same-url");
  });

  it("groups distinct takes on the same headline as related, without hiding them", () => {
    const s = app.pipeline.ingest(
      other,
      [{ guid: "o2", url: "https://other.example/energy-opinion", title: "Energy prices to rise sharply, critics warn", contentHtml: `<p>${LOREM("opinion piece with a very different argument", 220)}</p>` }],
      { via: "poll" },
    );
    expect(s.related).toBe(1);
    const item = app.items.list(u1.id, { query: "title:critics" }).items[0];
    expect(item.hidden).toBe(false);
    expect(item.related).toBeGreaterThanOrEqual(1);
  });

  it("updates edited items in place instead of creating new unread items", () => {
    const before = app.db.get<{ n: number }>("SELECT COUNT(*) n FROM items")!.n;
    const s = app.pipeline.ingest(wire, [{ guid: "w1", url: "https://wire.example/1", title: "Energy prices to rise (updated)", contentHtml: `<p>${body} Update.</p>` }], { via: "poll" });
    expect(s.updated).toBe(1);
    expect(app.db.get<{ n: number }>("SELECT COUNT(*) n FROM items")!.n).toBe(before);
  });
});

describe("query language", () => {
  const item = (p: Partial<EvalItem> = {}): ItemTokens =>
    new ItemTokens({
      title: "EU agrees carbon tax on imports",
      author: "Jane Smith",
      text: "Brussels — The European Union agreed a carbon border tax. Café owners were not consulted.",
      url: "https://news.example/eu/carbon",
      sourceId: 7,
      sourceTitle: "News Example",
      folder: "Politics",
      tags: ["later"],
      kind: "article",
      lang: "en",
      publishedAt: Date.now() - 2 * 86400_000,
      enclosureTypes: [],
      ...p,
    });
  const m = (q: string, p?: Partial<EvalItem>) => evaluate(parseQuery(q), item(p));

  it.each([
    ["carbon", true],
    ["carbon tax", true],
    ['"carbon tax"', true],
    ['"tax carbon"', false],
    ["carbon -tax", false],
    ["carbon NOT imports", false],
    ["(oil OR carbon) eu", true],
    ["oil OR gas", false],
    ["cafe", true],
    ["carb*", true],
    ["title:carbon", true],
    ["title:brussels", false],
    ["author:smith", true],
    ["site:example", true],
    ["site:news.example", true],
    ["site:other.example", false],
    ["feed:7", true],
    ['feed:"news ex"', true],
    ["folder:politics", true],
    ["#later", true],
    ["tag:other", false],
    ["is:unread", true],
    ["is:starred", false],
    ["newer:7d", true],
    ["older:1d", true],
    ["after:2000-01-01 before:2100-01-01", true],
    ["lang:de", false],
    ["kind:article has:image", false],
    ["/carbon\\s+border/i", true],
    ["title:/^EU/", true],
    ["", true],
  ])("%s → %s", (q, expected) => {
    expect(m(q)).toBe(expected);
  });

  it("rejects invalid regexes", () => {
    expect(() => parseQuery("/(unclosed/")).toThrow(QueryError);
  });

  it("SQL compilation agrees with in-memory evaluation", () => {
    const app = makeApp();
    const u = app.users.create("q@example.com", "password123");
    const src = app.sources.findOrCreate("feed", "https://news.example/feed", {}, null, "News Example");
    app.db.run("INSERT INTO subscriptions(user_id, source_id, folder, created_at) VALUES (?,?,?,?)", u.id, src.id, "Politics", Date.now());
    const docs = [
      { title: "EU agrees carbon tax on imports", text: "Brussels agreed a carbon border tax.", url: "https://news.example/eu" },
      { title: "Oil prices fall", text: "Crude oil fell on Monday as demand weakened.", url: "https://news.example/oil" },
      { title: "Café culture in Paris", text: "Owners of cafés talk about carbon footprints.", url: "https://news.example/cafe" },
      { title: "Gas and oil stocks", text: "Energy stocks rallied.", url: "https://markets.example/energy" },
    ];
    app.pipeline.ingest(src, docs.map((d, i) => ({ guid: `g${i}`, url: d.url, title: d.title, contentHtml: `<p>${d.text}</p>`, published: Date.now() - i * 3600_000 })), { via: "poll" });
    const queries = ["carbon", "oil OR gas", "carbon -tax", '"carbon tax"', "title:oil", "cafe", "folder:politics carbon", "site:markets.example", "oil -title:gas", "(carbon OR oil) is:unread", "/^oil/i", "carb*"];
    const all = app.items.list(u.id, { limit: 100 }).items;
    for (const q of queries) {
      const sql = new Set(app.items.list(u.id, { query: q, limit: 100 }).items.map((i) => i.id));
      const mem = new Set(
        all
          .filter((i) => {
            const body = app.db.get<{ text: string }>("SELECT text FROM item_bodies WHERE item_id=?", i.id)!.text;
            return evaluate(parseQuery(q), new ItemTokens({ title: i.title, text: body, url: i.url ?? "", sourceId: i.sourceId, folder: "Politics", kind: i.kind, publishedAt: i.publishedAt, read: false }));
          })
          .map((i) => i.id),
      );
      expect([...sql].sort(), q).toEqual([...mem].sort());
    }
    void app.stop();
  });
});

describe("percolator", () => {
  it("extracts selective anchors", () => {
    expect([...anchors(parseQuery("climate"))!]).toEqual(["climate"]);
    expect([...anchors(parseQuery("climate OR weather"))!].sort()).toEqual(["climate", "weather"]);
    expect([...anchors(parseQuery('"carbon border tax" europe'))!]).toEqual(["carbon"]);
    expect(anchors(parseQuery("-climate"))).toBeNull();
    expect(anchors(parseQuery("feed:3 is:unread"))).toBeNull();
    expect(anchors(parseQuery("feed:3 climate"))).toEqual(new Set(["climate"]));
    expect(anchors(parseQuery("climate OR feed:3"))).toBeNull();
  });

  it("never misses a matching rule (candidates ⊇ matches) and prunes most rules", () => {
    const words = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon".split(" ");
    let seed = 42;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
    const perc = new Percolator<number>();
    const rules: Array<{ id: number; q: string }> = [];
    for (let i = 0; i < 400; i++) {
      const a = words[rnd(words.length)],
        b = words[rnd(words.length)],
        c = words[rnd(words.length)];
      const shapes = [`${a}`, `${a} ${b}`, `${a} OR ${b}`, `${a} -${b}`, `"${a} ${b}" OR ${c}`, `(${a} OR ${b}) ${c}`, `-${a}`, `title:${a}`];
      const q = shapes[rnd(shapes.length)];
      rules.push({ id: i, q });
      perc.add(i, parseQuery(q));
    }
    let candidates = 0;
    for (let t = 0; t < 50; t++) {
      const text = Array.from({ length: 6 }, () => words[rnd(words.length)]).join(" ");
      const tk = new ItemTokens({ title: text, text: "", sourceId: 1, kind: "article", publishedAt: Date.now() });
      const cand = perc.candidates(tk.set("any"));
      candidates += cand.size;
      for (const r of rules) if (evaluate(parseQuery(r.q), tk)) expect(cand.has(r.id), `${r.q} vs ${text}`).toBe(true);
    }
    expect(candidates / (50 * rules.length)).toBeLessThan(0.75);
  });
});

describe("rules fire once per story cluster", () => {
  it("applies state actions to every copy but side effects once", () => {
    const app = makeApp();
    const u = app.users.create("r@example.com", "password123");
    const a = app.sources.findOrCreate("feed", "https://a.example/feed");
    const b = app.sources.findOrCreate("feed", "https://b.example/feed");
    for (const s of [a, b]) app.db.run("INSERT INTO subscriptions(user_id, source_id, options, created_at) VALUES (?,?,?,?)", u.id, s.id, '{"dedup":"off"}', Date.now());
    const effects: string[] = [];
    app.rules.setSideEffectHandler((action, rule, itemId) => effects.push(`${rule.id}:${action.type}:${itemId}`));
    app.db.run(
      "INSERT INTO rules(user_id, name, query, actions, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      u.id,
      "Energy",
      "energy prices",
      JSON.stringify([{ type: "tag", tag: "energy" }, { type: "webhook" }]),
      Date.now(),
      Date.now(),
    );
    app.rules.invalidate();
    const body = `<p>${LOREM("energy prices", 150)}</p>`;
    app.pipeline.ingest(a, [{ guid: "1", url: "https://a.example/1", title: "Energy prices rise", contentHtml: body }], { via: "poll" });
    app.pipeline.ingest(b, [{ guid: "1", url: "https://b.example/1", title: "Energy prices rise", contentHtml: body }], { via: "poll" });
    expect(effects).toHaveLength(1);
    expect(app.items.list(u.id, { query: "tag:energy" }).items).toHaveLength(2);
    void app.stop();
  });
});

describe("scheduler", () => {
  const H = 3600_000;
  const now = Date.now();
  it("polls busy sources often and quiet ones rarely", () => {
    const busy = computeSchedule({ recentDates: Array.from({ length: 10 }, (_, i) => now - i * 0.5 * H), subscribers: 1 });
    const quiet = computeSchedule({ recentDates: Array.from({ length: 10 }, (_, i) => now - i * 48 * H), subscribers: 1 });
    expect(busy.tier).toBe("hot");
    expect(busy.intervalS).toBeLessThanOrEqual(15 * 60);
    expect(quiet.tier).toBe("cold");
    expect(quiet.intervalS).toBeGreaterThan(busy.intervalS);
  });
  it("respects publisher hints, popularity, WebSub, errors and Retry-After", () => {
    const dates = Array.from({ length: 10 }, (_, i) => now - i * 2 * H);
    const base = computeSchedule({ recentDates: dates, subscribers: 1 }).intervalS;
    expect(computeSchedule({ recentDates: dates, subscribers: 500 }).intervalS).toBeLessThan(base);
    expect(computeSchedule({ recentDates: dates, subscribers: 1, minIntervalS: 4 * 3600 }).intervalS).toBe(4 * 3600);
    expect(computeSchedule({ recentDates: dates, subscribers: 1, websubActive: true })).toEqual({ intervalS: 6 * 3600, tier: "realtime" });
    expect(computeSchedule({ recentDates: [], subscribers: 1, errorCount: 3 }).intervalS).toBe(20 * 60);
    expect(computeSchedule({ recentDates: [], subscribers: 1, retryAfterMs: 120_000 }).intervalS).toBe(120);
  });
});

describe("robots.txt", () => {
  const groups = parseRobots(`User-agent: *\nDisallow: /private\nAllow: /private/ok\n\nUser-agent: RSSListenerBot\nDisallow: /nobots\nDisallow: /*.pdf$\n`);
  it("uses the most specific group and longest match", () => {
    expect(isAllowed(groups, "RSSListenerBot/0.1", "/nobots/x")).toBe(false);
    expect(isAllowed(groups, "RSSListenerBot/0.1", "/private")).toBe(true);
    expect(isAllowed(groups, "RSSListenerBot/0.1", "/doc.pdf")).toBe(false);
    expect(isAllowed(groups, "OtherBot", "/private/x")).toBe(false);
    expect(isAllowed(groups, "OtherBot", "/private/ok/1")).toBe(true);
  });
});
