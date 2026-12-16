import zlib from "node:zlib";
import fs from "node:fs";
import { DomUtils, parseDocument } from "htmlparser2";
import type { ChildNode, Element } from "domhandler";
import type { App } from "../app.js";
import { now, parseJson } from "../db/db.js";
import { parseQuery } from "../query/ast.js";
import { validateActions } from "../rules/engine.js";
import { htmlToText } from "../normalize/text.js";
import { exportOpml } from "./opml.js";

/**
 * Exports in formats people can open without special tools:
 * - html: a single web page that opens in any browser and prints well (Save as PDF)
 * - md: Markdown for notes apps (Obsidian, Joplin, Notion, Logseq…)
 * - csv: a spreadsheet (Excel, Numbers, Google Sheets, LibreOffice)
 * - json: structured data for developers
 * Plus a ZIP with everything, and rules as a JSON file that can be imported again.
 */

export type ItemFormat = "html" | "md" | "csv" | "json";
export type ItemContent = "full" | "summary" | "titles";

export interface ExportItem {
  id: number;
  title: string;
  url: string | null;
  source: string;
  folder: string | null;
  author: string | null;
  publishedAt: number;
  tags: string[];
  starred: boolean;
  read: boolean;
  summary: string | null;
  aiSummary: string | null;
  html: string | null;
}

export interface ExportFile {
  filename: string;
  contentType: string;
  body: Buffer;
}

const MAX_ITEMS = 5000;

// ─── Collecting items ──────────────────────────────────────────────────────

export function collectItems(app: App, userId: number, q: { stream?: string; query?: string; limit?: number; unreadOnly?: boolean }): ExportItem[] {
  const max = Math.min(Math.max(q.limit ?? 500, 1), MAX_ITEMS);
  const out: ExportItem[] = [];
  let cursor: string | undefined;
  while (out.length < max) {
    const page = app.items.list(userId, { stream: q.stream, query: q.query, unreadOnly: q.unreadOnly, limit: Math.min(500, max - out.length), cursor });
    for (const i of page.items)
      out.push({
        id: i.id,
        title: i.title,
        url: i.url,
        source: i.sourceTitle,
        folder: i.folder,
        author: i.author,
        publishedAt: i.publishedAt,
        tags: i.tags,
        starred: i.starred,
        read: i.read,
        summary: i.summary,
        aiSummary: null,
        html: null,
      });
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  return out;
}

/** Items by id (used for "everything I keep"), newest first. */
export function itemsByIds(app: App, userId: number, ids: number[]): ExportItem[] {
  const out: ExportItem[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = app.db.all<any>(
      `SELECT i.id, i.title, i.url, i.author, i.summary, ui.published_at, ui.read, ui.starred, sub.folder,
              COALESCE(sub.title, NULLIF(s.title, ''), s.url) source_title,
              (SELECT GROUP_CONCAT(t.name, char(31)) FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = i.id AND it.user_id = ui.user_id) tags
       FROM user_items ui JOIN items i ON i.id = ui.item_id JOIN sources s ON s.id = i.source_id
       LEFT JOIN subscriptions sub ON sub.user_id = ui.user_id AND sub.source_id = i.source_id
       WHERE ui.user_id=? AND ui.item_id IN (${chunk.map(() => "?").join(",")})`,
      userId,
      ...chunk,
    );
    for (const r of rows)
      out.push({
        id: r.id,
        title: r.title,
        url: r.url,
        source: r.source_title,
        folder: r.folder,
        author: r.author,
        publishedAt: r.published_at,
        tags: r.tags ? String(r.tags).split("\u001f") : [],
        starred: !!r.starred,
        read: !!r.read,
        summary: r.summary,
        aiSummary: null,
        html: null,
      });
  }
  return out.sort((a, b) => b.publishedAt - a.publishedAt || b.id - a.id);
}

/** Fill in article text (full text when it was fetched) and the newest AI summary. */
export function withContent(app: App, userId: number, items: ExportItem[], content: ItemContent): ExportItem[] {
  if (content === "titles" || !items.length) return items;
  const byId = new Map(items.map((i) => [i.id, i]));
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const marks = chunk.map(() => "?").join(",");
    if (content === "full") {
      for (const b of app.db.all<{ item_id: number; html: string | null; full_html: string | null }>(`SELECT item_id, html, full_html FROM item_bodies WHERE item_id IN (${marks})`, ...chunk)) {
        byId.get(b.item_id)!.html = b.full_html || b.html;
      }
    }
    for (const e of app.db.all<{ item_id: number; content: string }>(
      `SELECT item_id, content FROM enrichments WHERE task='summary' AND item_id IN (${marks}) AND (user_id IS NULL OR user_id=?) ORDER BY created_at`,
      ...chunk,
      userId,
    )) {
      byId.get(e.item_id)!.aiSummary = e.content;
    }
  }
  return items;
}

/** Article ids a user keeps: starred, tagged, saved pages, uploads, newsletters and other private sources. */
export function keptItemIds(app: App, userId: number): number[] {
  return app.db
    .all<{ item_id: number }>(
      `SELECT ui.item_id FROM user_items ui JOIN items i ON i.id = ui.item_id
       WHERE ui.user_id=? AND (ui.starred=1
         OR EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id = ui.item_id AND it.user_id = ui.user_id)
         OR i.source_id IN (SELECT id FROM sources WHERE owner_user_id=?))`,
      userId,
      userId,
    )
    .map((r) => r.item_id);
}

// ─── Formats ───────────────────────────────────────────────────────────────

export function renderItems(app: App, userId: number, title: string, items: ExportItem[], format: ItemFormat, content: ItemContent, opts: { view?: boolean } = {}): ExportFile {
  const fmt = dateFormatter(app, userId);
  const base = `${slug(title)}-${new Date().toISOString().slice(0, 10)}`;
  switch (format) {
    case "md":
      return { filename: `${base}.md`, contentType: "text/markdown; charset=utf-8", body: Buffer.from(toMarkdown(title, items, content, fmt)) };
    case "csv":
      return { filename: `${base}.csv`, contentType: "text/csv; charset=utf-8", body: Buffer.from("\ufeff" + toCsv(items, content, fmt)) };
    case "json":
      return { filename: `${base}.json`, contentType: "application/json; charset=utf-8", body: Buffer.from(JSON.stringify(toJson(title, items, content), null, 2)) };
    default:
      return { filename: `${base}.html`, contentType: "text/html; charset=utf-8", body: Buffer.from(toHtml(title, items, content, fmt, !!opts.view)) };
  }
}

type DateFmt = (ms: number) => string;

function dateFormatter(app: App, userId: number): DateFmt {
  const tz = app.users.byId(userId)?.timezone;
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: tz || "UTC", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
  return (ms) => f.format(new Date(ms));
}

function meta(i: ExportItem, fmt: DateFmt): string[] {
  return [i.source, i.author ?? "", fmt(i.publishedAt)].filter(Boolean);
}

function toMarkdown(title: string, items: ExportItem[], content: ItemContent, fmt: DateFmt): string {
  const single = items.length === 1;
  const parts: string[] = [];
  if (single) {
    const i = items[0];
    // Front matter: notes apps (Obsidian, Logseq, Hugo…) read it as properties.
    parts.push(
      [
        "---",
        `title: ${yaml(i.title)}`,
        i.url ? `source_url: ${yaml(i.url)}` : "",
        `source: ${yaml(i.source)}`,
        i.author ? `author: ${yaml(i.author)}` : "",
        `published: ${new Date(i.publishedAt).toISOString()}`,
        i.tags.length ? `tags: [${i.tags.map(yaml).join(", ")}]` : "",
        "---",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  } else {
    parts.push(`# ${mdEscape(title)}`, `Exported from RSSListener on ${fmt(now())}. ${items.length} article${items.length === 1 ? "" : "s"}.`);
  }
  for (const i of items) {
    const h = single ? "#" : "##";
    const head = i.url ? `${h} [${mdEscape(i.title)}](${mdUrl(i.url)})` : `${h} ${mdEscape(i.title)}`;
    const line = [...meta(i, fmt), ...i.tags.map((t) => `#${t.replace(/\s+/g, "-")}`), i.starred ? "★" : ""].filter(Boolean).join(" · ");
    const block = [head, `*${mdEscape(line)}*`];
    if (content !== "titles") {
      if (i.aiSummary) block.push(`> **Summary:** ${i.aiSummary.replace(/\n+/g, "\n> ")}`);
      if (content === "full" && i.html) block.push(htmlToMarkdown(i.html));
      else if (i.summary) block.push(mdEscape(i.summary));
    }
    parts.push(block.join("\n\n"));
  }
  return parts.join(single ? "\n\n" : "\n\n---\n\n") + "\n";
}

function toCsv(items: ExportItem[], content: ItemContent, fmt: DateFmt): string {
  const head = ["Title", "Link", "Source", "Folder", "Author", "Published", "Tags", "Starred", "Read"];
  if (content !== "titles") head.push("Summary");
  if (content === "full") head.push("Text");
  const rows = items.map((i) => {
    const r: unknown[] = [i.title, i.url, i.source, i.folder, i.author, fmt(i.publishedAt), i.tags.join(", "), i.starred ? "yes" : "no", i.read ? "yes" : "no"];
    if (content !== "titles") r.push(i.aiSummary ?? i.summary);
    if (content === "full") r.push(i.html ? htmlToText(i.html).slice(0, 32_000) : "");
    return r;
  });
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

function toJson(title: string, items: ExportItem[], content: ItemContent) {
  return {
    title,
    exportedAt: new Date().toISOString(),
    count: items.length,
    items: items.map((i) => ({
      id: i.id,
      title: i.title,
      url: i.url,
      source: i.source,
      folder: i.folder,
      author: i.author,
      published: new Date(i.publishedAt).toISOString(),
      tags: i.tags,
      starred: i.starred,
      read: i.read,
      ...(content !== "titles" ? { summary: i.summary, aiSummary: i.aiSummary } : {}),
      ...(content === "full" ? { contentHtml: i.html, contentText: i.html ? htmlToText(i.html) : null } : {}),
    })),
  };
}

function toHtml(title: string, items: ExportItem[], content: ItemContent, fmt: DateFmt, view = false): string {
  const e = escapeHtml;
  const single = items.length === 1;
  const toc =
    !single && content === "full" && items.length > 1
      ? `<nav class="toc"><h2>Contents</h2><ol>${items.map((i) => `<li><a href="#a${i.id}">${e(i.title)}</a></li>`).join("")}</ol></nav>`
      : "";
  const articles = items
    .map((i) => {
      const t = i.url ? `<a href="${e(i.url)}">${e(i.title)}</a>` : e(i.title);
      const tags = i.tags.length ? ` · ${i.tags.map((x) => `<span class="tag">#${e(x)}</span>`).join(" ")}` : "";
      let body = "";
      if (content !== "titles") {
        if (i.aiSummary) body += `<aside class="summary"><strong>Summary</strong><p>${e(i.aiSummary).replace(/\n+/g, "</p><p>")}</p></aside>`;
        // Stored article HTML was sanitized on arrival (allowlist, no scripts or trackers).
        if (content === "full" && i.html) body += `<div class="body">${i.html}</div>`;
        else if (i.summary) body += `<p>${e(i.summary)}</p>`;
      }
      return `<article id="a${i.id}" class="${content}"><${single ? "h1" : "h2"}>${t}</${single ? "h1" : "h2"}><p class="meta">${meta(i, fmt).map(e).join(" · ")}${i.starred ? " · ★" : ""}${tags}</p>${body}</article>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src * data:; media-src *; style-src 'unsafe-inline'">
<title>${e(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 18px/1.6 "Iowan Old Style", Charter, Georgia, serif; max-width: 44em; margin: 2em auto; padding: 0 1em; }
  h1, h2 { font-family: system-ui, sans-serif; line-height: 1.25; }
  h2 { font-size: 1.3em; margin-top: 2.2em; }
  a { color: #2f6fed; }
  .meta, .intro { color: #6b7280; font: 14px/1.4 system-ui, sans-serif; }
  .tag { white-space: nowrap; }
  .summary { border-left: 3px solid #2f6fed; padding: .2em 1em; margin: 1em 0; background: rgb(47 111 237 / .07); }
  .body img, .body video { max-width: 100%; height: auto; }
  .body pre { overflow: auto; }
  article.titles h2, article.summary h2 { margin-top: 1.4em; }
  .toc ol { padding-left: 1.4em; }
  .print-hint { font: 14px/1.4 system-ui, sans-serif; background: #fff8db; color: #5c4400; border: 1px solid #f0d77a; border-radius: 8px; padding: .6em 1em; }
  @media print {
    .print-hint { display: none; }
    body { font-size: 12pt; margin: 0; max-width: none; }
    a { color: inherit; }
    .body a[href^="http"]::after { content: " (" attr(href) ")"; font-size: 9pt; color: #555; word-break: break-all; }
    article.full + article.full { break-before: page; }
    .toc { break-after: page; }
  }
</style>
</head>
<body>
${view ? `<p class="print-hint">To save as PDF: press <b>Ctrl+P</b> (<b>⌘P</b> on a Mac), or use your browser's Print menu, then choose <b>Save as PDF</b>.</p>` : ""}
${single ? "" : `<h1>${e(title)}</h1><p class="intro">Exported from RSSListener on ${e(fmt(now()))} · ${items.length} article${items.length === 1 ? "" : "s"}</p>`}
${toc}
${articles}
</body>
</html>
`;
}

// ─── Subscriptions ─────────────────────────────────────────────────────────

export function exportSubscriptions(app: App, userId: number, format: "opml" | "csv", folder?: string): ExportFile {
  const date = new Date().toISOString().slice(0, 10);
  const name = folder ? `rsslistener-${slug(folder)}-${date}` : `rsslistener-subscriptions-${date}`;
  if (format === "opml") {
    const xml = exportOpml(app, userId, folder);
    return { filename: `${name}.opml`, contentType: "text/x-opml; charset=utf-8", body: Buffer.from(xml) };
  }
  const rows = app.db.all<{ title: string | null; stitle: string; folder: string | null; kind: string; url: string; site_url: string | null; status: string; last_success_at: number | null; created_at: number }>(
    `SELECT sub.title, s.title stitle, sub.folder, s.kind, s.url, s.site_url, s.status, s.last_success_at, sub.created_at
     FROM subscriptions sub JOIN sources s ON s.id = sub.source_id
     WHERE sub.user_id=? ${folder ? "AND sub.folder=?" : ""} ORDER BY LOWER(COALESCE(sub.folder,'')), LOWER(COALESCE(sub.title, s.title))`,
    ...(folder ? [userId, folder] : [userId]),
  );
  const fmt = dateFormatter(app, userId);
  const kinds: Record<string, string> = { feed: "Feed", webpage: "Web page", bluesky: "Bluesky", email: "Newsletter", push: "From an app", upload: "Uploads", saved: "Saved pages" };
  const lines = [
    ["Name", "Folder", "Type", "Feed address", "Website", "Status", "Last new article", "Added"],
    ...rows.map((r) => [
      r.title ?? (r.stitle || r.url),
      r.folder,
      kinds[r.kind] ?? r.kind,
      ["email", "push", "upload", "saved"].includes(r.kind) ? "" : r.url,
      r.site_url,
      r.status === "active" ? "working" : r.status,
      r.last_success_at ? fmt(r.last_success_at) : "",
      fmt(r.created_at),
    ]),
  ];
  return { filename: `${name}.csv`, contentType: "text/csv; charset=utf-8", body: Buffer.from("\ufeff" + lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n") };
}

// ─── Rules ─────────────────────────────────────────────────────────────────

export function exportRules(app: App, userId: number) {
  const rows = app.db.all<{ name: string; kind: string; query: string; scope: string; actions: string; enabled: number }>(
    "SELECT name, kind, query, scope, actions, enabled FROM rules WHERE user_id=? ORDER BY id",
    userId,
  );
  return {
    format: "rsslistener-rules",
    version: 1,
    exportedAt: new Date().toISOString(),
    rules: rows.map((r) => ({
      name: r.name,
      kind: r.kind,
      query: r.query,
      scope: r.scope,
      enabled: !!r.enabled,
      // Webhook ids only make sense on this account: an imported rule sends to all connected apps.
      actions: parseJson<Array<Record<string, unknown>>>(r.actions, []).map((a) => (a.type === "webhook" ? { type: "webhook" } : a)),
    })),
  };
}

export function importRules(app: App, userId: number, data: unknown): { imported: number; skipped: Array<{ name: string; reason: string }> } {
  const doc = data as { format?: string; rules?: unknown };
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.rules)) throw new Error("This is not a rules file from RSSListener.");
  const existing = new Set(app.db.all<{ name: string; query: string }>("SELECT name, query FROM rules WHERE user_id=?", userId).map((r) => `${r.name}\u0000${r.query}`));
  let imported = 0;
  const skipped: Array<{ name: string; reason: string }> = [];
  const t = now();
  for (const raw of doc.rules.slice(0, 500) as Array<Record<string, unknown>>) {
    const name = String(raw?.name ?? "").slice(0, 200) || "Imported rule";
    try {
      const query = String(raw?.query ?? "");
      if (!query.trim() || query.length > 4000) throw new Error("missing search words");
      parseQuery(query);
      const kind = raw.kind === "monitor" ? "monitor" : "filter";
      const scope = kind === "monitor" && raw.scope === "public" ? "public" : "subscriptions";
      const actions = validateActions(Array.isArray(raw.actions) ? raw.actions : []);
      if (existing.has(`${name}\u0000${query}`)) {
        skipped.push({ name, reason: "you already have it" });
        continue;
      }
      app.db.run(
        "INSERT INTO rules(user_id, name, kind, query, scope, actions, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        userId,
        name,
        kind,
        query,
        scope,
        JSON.stringify(actions),
        raw.enabled === false ? 0 : 1,
        t,
        t,
      );
      existing.add(`${name}\u0000${query}`);
      imported++;
    } catch (e) {
      skipped.push({ name, reason: (e as Error).message });
    }
  }
  if (imported) app.rules.invalidate();
  return { imported, skipped };
}

// ─── Everything (ZIP) ──────────────────────────────────────────────────────

const MAX_ORIGINALS_BYTES = 500 * 1024 * 1024;

export function exportEverything(app: App, userId: number): ExportFile {
  const date = new Date().toISOString().slice(0, 10);
  const kept = withContent(app, userId, itemsByIds(app, userId, keptItemIds(app, userId)), "full");
  const files: ZipEntry[] = [];
  const add = (name: string, data: string | Buffer) => files.push({ name, data: typeof data === "string" ? Buffer.from(data) : data });

  add("subscriptions.opml", exportOpml(app, userId));
  add("subscriptions.csv", exportSubscriptions(app, userId, "csv").body);
  add("rules.json", JSON.stringify(exportRules(app, userId), null, 2));
  add("kept-articles.html", renderItems(app, userId, "Articles I keep", kept, "html", "full").body);
  add("kept-articles.md", renderItems(app, userId, "Articles I keep", kept, "md", "full").body);
  add("kept-articles.csv", renderItems(app, userId, "Articles I keep", kept, "csv", "summary").body);
  add("account.json", JSON.stringify(app.compliance.exportUser(userId), null, 2));

  let originals = 0;
  let skippedOriginals = 0;
  const names = new Set<string>();
  for (const u of app.db.all<{ filename: string; blob_path: string | null }>("SELECT filename, blob_path FROM uploads WHERE user_id=? AND keep_original=1 AND blob_path IS NOT NULL ORDER BY id", userId)) {
    try {
      const size = fs.statSync(u.blob_path!).size;
      if (originals + size > MAX_ORIGINALS_BYTES) {
        skippedOriginals++;
        continue;
      }
      let name = u.filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 150) || "file";
      for (let n = 2; names.has(name); n++) name = name.replace(/(\.[^.]*)?$/, ` (${n})$1`);
      names.add(name);
      add(`uploaded-files/${name}`, fs.readFileSync(u.blob_path!));
      originals += size;
    } catch {
      /* file already removed */
    }
  }

  const readme: Array<string | null> = [
    "Your RSSListener export",
    `Made on ${new Date().toUTCString()}`,
    "",
    "What is inside:",
    "",
    "  kept-articles.html   Articles you keep (starred, tagged, saved pages, uploads and newsletters).",
    "                       Opens in any web browser. To make a PDF, open it and choose Print, then Save as PDF.",
    "  kept-articles.md     The same articles as Markdown, for notes apps like Obsidian, Joplin or Notion.",
    "  kept-articles.csv    A list of the same articles for Excel, Numbers or Google Sheets.",
    "  subscriptions.opml   Your subscriptions. Import this file into almost any feed reader.",
    "  subscriptions.csv    Your subscriptions as a spreadsheet.",
    "  rules.json           Your rules and alerts. Import it again in RSSListener: Rules & alerts, then Import.",
    "  account.json         Everything else stored about your account, as data (settings, history, devices).",
    originals ? "  uploaded-files/      Original files you chose to keep when you uploaded them." : null,
    skippedOriginals ? `                       ${skippedOriginals} large file(s) were left out. Download them one by one in RSSListener.` : null,
    "",
    "Passwords, keys and secret addresses are not included.",
    "",
  ];
  add("README.txt", readme.filter((l) => l !== null).join("\r\n"));
  // README first, so it is the first thing people see.
  files.unshift(files.pop()!);
  return { filename: `rsslistener-export-${date}.zip`, contentType: "application/zip", body: zip(files) };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/** HTML to Markdown for article bodies (headings, lists, links, images, quotes, code, tables). */
export function htmlToMarkdown(html: string): string {
  const doc = parseDocument(html, { decodeEntities: true });
  return render(doc.children, { pre: false })
    .replace(/[ \t]+\n/g, (m) => (m.startsWith("  ") ? "  \n" : "\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface Ctx {
  pre: boolean;
}

function render(nodes: ChildNode[], ctx: Ctx): string {
  return nodes.map((n) => renderNode(n, ctx)).join("");
}

function isTag(n: ChildNode): n is Element {
  return n.type === "tag" || n.type === "script" || n.type === "style";
}

function renderNode(n: ChildNode, ctx: Ctx): string {
  if (n.type === "text") return ctx.pre ? n.data : mdEscape(n.data.replace(/\s+/g, " "));
  if (!isTag(n)) return "";
  const el = n;
  const name = el.name.toLowerCase();
  const inner = () => render(el.children, ctx);
  const block = (s: string) => `\n\n${s.trim()}\n\n`;
  const wrap = (mark: string) => {
    const s = inner();
    const t = s.trim();
    if (!t) return s;
    return `${s.match(/^\s*/)![0]}${mark}${t}${mark}${s.match(/\s*$/)![0]}`;
  };
  switch (name) {
    case "script":
    case "style":
    case "noscript":
    case "template":
    case "iframe":
    case "button":
    case "form":
      return "";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return block(`${"#".repeat(Number(name[1]))} ${inner().replace(/\s+/g, " ").trim()}`);
    case "p":
    case "div":
    case "section":
    case "article":
    case "header":
    case "footer":
    case "main":
    case "figure":
    case "details":
    case "summary":
    case "dl":
      return block(inner());
    case "dt":
      return block(`**${inner().trim()}**`);
    case "dd":
      return block(inner());
    case "figcaption":
      return block(`*${inner().trim()}*`);
    case "br":
      return "  \n";
    case "hr":
      return block("---");
    case "strong":
    case "b":
      return wrap("**");
    case "em":
    case "i":
    case "cite":
      return wrap("*");
    case "del":
    case "s":
    case "strike":
      return wrap("~~");
    case "code":
      return ctx.pre ? DomUtils.textContent(el) : "`" + DomUtils.textContent(el).replace(/`/g, "\u02cb") + "`";
    case "pre": {
      const code = el.children.find(isTag);
      const lang = ((code && DomUtils.getAttributeValue(code, "class")) ?? "").match(/language-([\w-]+)/)?.[1] ?? "";
      return `\n\n\`\`\`${lang}\n${DomUtils.textContent(el).replace(/\n$/, "")}\n\`\`\`\n\n`;
    }
    case "a": {
      const href = el.attribs.href;
      const text = inner().trim();
      if (!href || href.startsWith("javascript:")) return text;
      return `[${text || href}](${mdUrl(href)})`;
    }
    case "img": {
      const src = el.attribs.src;
      return src ? `![${mdEscape(el.attribs.alt ?? "")}](${mdUrl(src)})` : "";
    }
    case "ul":
    case "ol": {
      let n = Number(el.attribs.start) || 1;
      const lines = el.children
        .filter((c): c is Element => isTag(c) && c.name.toLowerCase() === "li")
        .map((li) => {
          const marker = name === "ol" ? `${n++}. ` : "- ";
          const body = render(li.children, ctx).trim().replace(/\n{2,}/g, "\n");
          return marker + body.split("\n").join("\n" + " ".repeat(marker.length));
        });
      return `\n\n${lines.join("\n")}\n\n`;
    }
    case "blockquote":
      return `\n\n${inner()
        .trim()
        .split("\n")
        .map((l) => `> ${l}`.trimEnd())
        .join("\n")}\n\n`;
    case "table": {
      const rows = DomUtils.findAll((e) => e.name.toLowerCase() === "tr", el.children).map((tr) =>
        tr.children.filter((c): c is Element => isTag(c) && /^t[hd]$/i.test(c.name)).map((c) => render(c.children, ctx).replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")),
      );
      if (!rows.length) return "";
      const width = Math.max(...rows.map((r) => r.length));
      const pad = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill("")].join(" | ")} |`;
      return `\n\n${[pad(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(pad)].join("\n")}\n\n`;
    }
    default:
      return inner();
  }
}

function mdEscape(s: string): string {
  return s.replace(/([\\`*_[\]<>])/g, "\\$1");
}

function mdUrl(u: string): string {
  return u.replace(/[ ()]/g, (c) => encodeURIComponent(c));
}

function yaml(s: string): string {
  return JSON.stringify(s);
}

export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  // Stop spreadsheet apps from running cell text as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function slug(s: string): string {
  return (
    s
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "rsslistener-export"
  );
}

/** Content-Disposition for a download, safe for any file name. */
export function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

// ─── A small ZIP writer (deflate, UTF-8 names; no ZIP64, so under 4 GB) ───────

interface ZipEntry {
  name: string;
  data: Buffer;
}

export function zip(entries: ZipEntry[], date = new Date()): Buffer {
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const crc = zlib.crc32(e.data) >>> 0;
    const deflated = zlib.deflateRawSync(e.data, { level: 6 });
    const stored = deflated.length >= e.data.length;
    const body = stored ? e.data : deflated;
    const method = stored ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x031e, 4); // made by: Unix, spec 3.0
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38); // file mode rw-r--r--
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + body.length;
    if (offset > 0xffffffff) throw new Error("export is too large for a ZIP file");
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}
