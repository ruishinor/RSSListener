import { encodeXML } from "entities";
import type { App } from "../app.js";
import { attr, findAll, parseXml } from "../ingest/parsers/xml.js";
import type { Element } from "domhandler";
import { log } from "../log.js";

export function exportOpml(app: App, userId: number, folder?: string): string {
  const subs = app.db.all<{ folder: string | null; title: string | null; stitle: string; url: string; site_url: string | null; kind: string }>(
    `SELECT sub.folder, sub.title, s.title stitle, s.url, s.site_url, s.kind FROM subscriptions sub JOIN sources s ON s.id = sub.source_id
     WHERE sub.user_id=? AND s.kind IN ('feed','webpage','bluesky') ${folder ? "AND sub.folder=?" : ""} ORDER BY sub.folder, COALESCE(sub.title, s.title)`,
    ...(folder ? [userId, folder] : [userId]),
  );
  const x = (s: string | null | undefined) => encodeXML(s ?? "");
  const outline = (s: (typeof subs)[number]) => {
    const name = s.title ?? s.stitle ?? s.url;
    return `<outline type="rss" text="${x(name)}" title="${x(name)}" xmlUrl="${x(s.url)}"${s.site_url ? ` htmlUrl="${x(s.site_url)}"` : ""}${s.kind !== "feed" ? ` rsslistenerKind="${x(s.kind)}"` : ""}/>`;
  };
  const folders = new Map<string, typeof subs>();
  const loose: typeof subs = [];
  for (const s of subs) {
    if (s.folder) folders.set(s.folder, [...(folders.get(s.folder) ?? []), s]);
    else loose.push(s);
  }
  const body = [
    ...loose.map((s) => `    ${outline(s)}`),
    ...[...folders].map(([f, list]) => `    <outline text="${x(f)}" title="${x(f)}">\n${list.map((s) => `      ${outline(s)}`).join("\n")}\n    </outline>`),
  ].join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>${x(folder ? `RSSListener subscriptions: ${folder}` : "RSSListener subscriptions")}</title>
    <dateCreated>${new Date().toUTCString()}</dateCreated>
  </head>
  <body>
${body}
  </body>
</opml>
`;
}

export function parseOpml(xmlText: string): Array<{ url: string; title?: string; folder?: string; kind?: string }> {
  const doc = parseXml(xmlText);
  const out: Array<{ url: string; title?: string; folder?: string; kind?: string }> = [];
  for (const o of findAll(doc, (e) => e.name.toLowerCase() === "outline" && !!attr(e, "xmlUrl"))) {
    const parent = o.parent as Element | null;
    const folder = parent && parent.name?.toLowerCase() === "outline" && !attr(parent, "xmlUrl") ? (attr(parent, "title") ?? attr(parent, "text")) : undefined;
    out.push({ url: attr(o, "xmlUrl")!, title: attr(o, "title") ?? attr(o, "text"), folder, kind: attr(o, "rsslistenerKind") });
  }
  return out;
}

export function importOpml(app: App, userId: number, xmlText: string): { imported: number; failed: Array<{ url: string; error: string }> } {
  const entries = parseOpml(xmlText);
  let imported = 0;
  const failed: Array<{ url: string; error: string }> = [];
  for (const e of entries) {
    try {
      const kind = e.kind === "bluesky" ? "bluesky" : "feed";
      app.sources.subscribe(userId, { kind, url: e.url, title: e.title }, { folder: e.folder, title: undefined });
      imported++;
    } catch (err) {
      failed.push({ url: e.url, error: (err as Error).message });
    }
  }
  log.info({ userId, imported, failed: failed.length }, "OPML import");
  return { imported, failed };
}
