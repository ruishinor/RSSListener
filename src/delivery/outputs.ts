import { escapeAttribute, escapeText, encodeXML } from "entities";
import type { App } from "../app.js";
import { now } from "../db/db.js";
import { randomToken } from "../util/crypto.js";
import { parseQuery } from "../query/ast.js";

/**
 * Output feeds: any stream + query republished as RSS 2.0, Atom 1.0 or JSON Feed 1.1 under an
 * unguessable token URL. Default mode is "excerpt" (title, link, summary) to respect
 * publishers' copyright; "full" includes the sanitized content for private use.
 */
export interface OutputRow {
  id: number;
  user_id: number;
  name: string;
  token: string;
  stream: string;
  query: string;
  mode: "excerpt" | "full";
  limit_n: number;
  created_at: number;
}

export type OutputFormat = "rss" | "atom" | "json";

const xml = (s: string | null | undefined) => encodeXML(s ?? "");

export class Outputs {
  constructor(private app: App) {}

  create(userId: number, input: { name: string; stream?: string; query?: string; mode?: "excerpt" | "full"; limit?: number }): OutputRow {
    parseQuery(input.query ?? "");
    const r = this.app.db.run(
      "INSERT INTO outputs(user_id, name, token, stream, query, mode, limit_n, created_at) VALUES (?,?,?,?,?,?,?,?)",
      userId,
      input.name.slice(0, 200),
      randomToken(24),
      input.stream ?? "all",
      input.query ?? "",
      input.mode === "full" ? "full" : "excerpt",
      Math.min(Math.max(input.limit ?? 50, 1), 200),
      now(),
    );
    return this.app.db.get<OutputRow>("SELECT * FROM outputs WHERE id=?", r.lastInsertRowid)!;
  }

  list(userId: number) {
    return this.app.db.all<OutputRow>("SELECT * FROM outputs WHERE user_id=? ORDER BY id", userId).map((o) => ({
      ...o,
      urls: Object.fromEntries((["rss", "atom", "json"] as const).map((f) => [f, this.url(o.token, f)])),
    }));
  }

  remove(userId: number, id: number): void {
    this.app.db.run("DELETE FROM outputs WHERE id=? AND user_id=?", id, userId);
  }

  url(token: string, format: OutputFormat): string {
    return `${this.app.cfg.publicUrl}/out/${token}.${format === "json" ? "json" : format === "atom" ? "atom" : "rss"}`;
  }

  render(token: string, format: OutputFormat): { contentType: string; body: string } | null {
    const out = this.app.db.get<OutputRow>("SELECT * FROM outputs WHERE token=?", token);
    if (!out) return null;
    const { items } = this.app.items.list(out.user_id, { stream: out.stream, query: out.query, limit: out.limit_n });
    const full = out.mode === "full";
    const bodies = new Map<number, string>();
    if (full && items.length) {
      for (const r of this.app.db.all<{ item_id: number; html: string | null; full_html: string | null }>(
        `SELECT item_id, html, full_html FROM item_bodies WHERE item_id IN (${items.map(() => "?").join(",")})`,
        ...items.map((i) => i.id),
      ))
        bodies.set(r.item_id, r.full_html ?? r.html ?? "");
    }
    const self = this.url(token, format);
    const home = this.app.cfg.publicUrl;
    const updated = new Date(items[0]?.publishedAt ?? now()).toISOString();
    const content = (i: (typeof items)[number]) =>
      full ? bodies.get(i.id) ?? "" : `<p>${escapeText(i.summary ?? "")}</p><p><a href="${escapeAttribute(i.url ?? "")}">Read at ${escapeText(i.sourceTitle)}</a></p>`;

    if (format === "json") {
      return {
        contentType: "application/feed+json; charset=utf-8",
        body: JSON.stringify(
          {
            version: "https://jsonfeed.org/version/1.1",
            title: out.name,
            home_page_url: home,
            feed_url: self,
            items: items.map((i) => ({
              id: String(i.id),
              url: i.url ?? undefined,
              title: i.title,
              content_html: content(i),
              summary: i.summary ?? undefined,
              image: i.imageUrl ?? undefined,
              date_published: new Date(i.publishedAt).toISOString(),
              authors: i.author ? [{ name: i.author }] : undefined,
              tags: i.tags.length ? i.tags : undefined,
              attachments: i.enclosures.length ? i.enclosures.map((e) => ({ url: e.url, mime_type: e.type ?? "application/octet-stream", size_in_bytes: e.length, duration_in_seconds: e.duration })) : undefined,
              _reader: { source: i.sourceTitle, story_id: i.clusterId },
            })),
          },
          null,
          2,
        ),
      };
    }
    if (format === "atom") {
      const entries = items
        .map(
          (i) => `  <entry>
    <id>${xml(`${home}/item/${i.id}`)}</id>
    <title>${xml(i.title)}</title>
    ${i.url ? `<link rel="alternate" href="${xml(i.url)}"/>` : ""}
    <updated>${new Date(i.publishedAt).toISOString()}</updated>
    ${i.author ? `<author><name>${xml(i.author)}</name></author>` : ""}
    <summary>${xml(i.summary)}</summary>
    <content type="html">${xml(content(i))}</content>
    ${i.enclosures.map((e) => `<link rel="enclosure" href="${xml(e.url)}"${e.type ? ` type="${xml(e.type)}"` : ""}${e.length ? ` length="${e.length}"` : ""}/>`).join("")}
    ${i.tags.map((t) => `<category term="${xml(t)}"/>`).join("")}
  </entry>`,
        )
        .join("\n");
      return {
        contentType: "application/atom+xml; charset=utf-8",
        body: `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${xml(self)}</id>
  <title>${xml(out.name)}</title>
  <link rel="self" href="${xml(self)}"/>
  <link rel="alternate" href="${xml(home)}"/>
  <updated>${updated}</updated>
  <generator>RSSListener</generator>
${entries}
</feed>
`,
      };
    }
    const rssItems = items
      .map(
        (i) => `    <item>
      <title>${xml(i.title)}</title>
      ${i.url ? `<link>${xml(i.url)}</link>` : ""}
      <guid isPermaLink="false">${xml(`${home}/item/${i.id}`)}</guid>
      <pubDate>${new Date(i.publishedAt).toUTCString()}</pubDate>
      ${i.author ? `<dc:creator>${xml(i.author)}</dc:creator>` : ""}
      <description>${xml(content(i))}</description>
      <source url="${xml(self)}">${xml(i.sourceTitle)}</source>
      ${i.enclosures[0] ? `<enclosure url="${xml(i.enclosures[0].url)}" type="${xml(i.enclosures[0].type ?? "application/octet-stream")}" length="${i.enclosures[0].length ?? 0}"/>` : ""}
      ${i.tags.map((t) => `<category>${xml(t)}</category>`).join("")}
    </item>`,
      )
      .join("\n");
    return {
      contentType: "application/rss+xml; charset=utf-8",
      body: `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${xml(out.name)}</title>
    <link>${xml(home)}</link>
    <description>${xml(`RSSListener output feed: ${out.stream}${out.query ? ` · ${out.query}` : ""}`)}</description>
    <atom:link rel="self" href="${xml(self)}" type="application/rss+xml"/>
    <lastBuildDate>${new Date(items[0]?.publishedAt ?? now()).toUTCString()}</lastBuildDate>
    <generator>RSSListener</generator>
${rssItems}
  </channel>
</rss>
`,
    };
  }
}
