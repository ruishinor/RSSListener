import fs from "node:fs";
import path from "node:path";
import { marked } from "marked";
import { simpleParser } from "mailparser";
import { escapeText } from "entities";
import type { App } from "../app.js";
import { now } from "../db/db.js";
import type { RawEntry } from "../core/types.js";
import { decodeBody, httpFetch } from "./fetch.js";
import { detectFormat, parseFeed } from "./parsers/index.js";
import { extractArticle, extractPageMeta, parseDom } from "../normalize/readability.js";
import { textToHtml } from "../normalize/normalizer.js";
import { importOpml } from "../delivery/opml.js";
import { mailToEntry } from "./email.js";
import { sha256Hex } from "../util/crypto.js";

/**
 * Uploaded documents become items (PDF24-style: processed locally, originals deleted after
 * extraction unless the user chooses to keep them). Also "save URL" (read later).
 */
export type UploadType = "pdf" | "html" | "markdown" | "text" | "eml" | "opml" | "feed";

export function detectUploadType(filename: string, mime: string | undefined, data: Buffer): UploadType {
  const ext = path.extname(filename).toLowerCase();
  const head = data.subarray(0, 1024).toString("latin1");
  if (head.startsWith("%PDF") || ext === ".pdf") return "pdf";
  if (ext === ".opml" || /<opml[\s>]/i.test(head)) return "opml";
  if (ext === ".eml" || mime === "message/rfc822" || /^(Received|Return-Path|From|MIME-Version|Delivered-To):/m.test(head.slice(0, 300))) return "eml";
  if (ext === ".md" || ext === ".markdown" || mime === "text/markdown") return "markdown";
  if ([".xml", ".rss", ".atom", ".json"].includes(ext) || /<(rss|feed|rdf:RDF)[\s>]/i.test(head)) return "feed";
  if (ext === ".html" || ext === ".htm" || mime === "text/html" || /<html[\s>]|<!doctype html/i.test(head)) return "html";
  return "text";
}

export async function pdfToEntry(data: Buffer, filename: string): Promise<RawEntry> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(data));
  const { text, totalPages } = await extractText(pdf, { mergePages: false });
  let title: string | undefined;
  let author: string | undefined;
  let created: string | undefined;
  try {
    const meta = await pdf.getMetadata();
    const info = (meta.info ?? {}) as Record<string, unknown>;
    title = typeof info.Title === "string" && info.Title.trim() ? info.Title.trim() : undefined;
    author = typeof info.Author === "string" ? info.Author : undefined;
    const m = typeof info.CreationDate === "string" ? info.CreationDate.match(/^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/) : null;
    if (m) created = `${m[1]}-${m[2] ?? "01"}-${m[3] ?? "01"}T${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}Z`;
  } catch {
    /* metadata is optional */
  }
  const pages = (text as string[]).map((p) => p.trim());
  const firstLine = pages.join("\n").split("\n").find((l) => l.trim().length > 3);
  const html = pages
    .map((p, i) => (p ? `<section><h4>Page ${i + 1}</h4>${textToHtml(p.replace(/([^\n])\n(?!\n)/g, "$1 "))}</section>` : ""))
    .join("");
  return {
    guid: `upload:${sha256Hex(data)}`,
    title: title ?? firstLine?.slice(0, 150) ?? filename,
    author,
    contentHtml: html || `<p>${escapeText(filename)} (no extractable text — scanned PDF?)</p>`,
    published: created,
    kind: "document",
    meta: { filename, pages: totalPages, type: "pdf" },
  };
}

export class Uploads {
  readonly dir: string;
  constructor(private app: App) {
    this.dir = path.join(app.cfg.dataDir, "uploads");
  }

  async handle(userId: number, file: { filename: string; mime?: string; data: Buffer; keepOriginal?: boolean }) {
    const type = detectUploadType(file.filename, file.mime, file.data);
    if (type === "opml") return { type, ...importOpml(this.app, userId, decodeBody(file.data)) };
    const sha = sha256Hex(file.data);
    let entries: RawEntry[] = [];
    if (type === "pdf") entries = [await pdfToEntry(file.data, file.filename)];
    else if (type === "eml") entries = [mailToEntry(await simpleParser(file.data), file.data)];
    else if (type === "markdown") {
      const md = decodeBody(file.data);
      const html = await marked.parse(md, { async: true, gfm: true });
      entries = [{ guid: `upload:${sha}`, title: md.match(/^#\s+(.+)$/m)?.[1] ?? file.filename, contentHtml: html, kind: "document", meta: { filename: file.filename, type } }];
    } else if (type === "html") {
      const html = decodeBody(file.data, file.mime);
      const art = extractArticle(html, "https://upload.invalid/");
      entries = [{ guid: `upload:${sha}`, title: art?.title || file.filename, contentHtml: art?.html ?? html, author: art?.byline, kind: "document", meta: { filename: file.filename, type } }];
    } else if (type === "feed") {
      const body = decodeBody(file.data, file.mime);
      if (detectFormat(body) !== "unknown") entries = parseFeed(body).entries;
    } else {
      const text = decodeBody(file.data, file.mime);
      entries = [{ guid: `upload:${sha}`, title: text.split("\n").find((l) => l.trim())?.slice(0, 150) ?? file.filename, contentHtml: textToHtml(text), kind: "document", meta: { filename: file.filename, type } }];
    }
    const source = this.app.sources.privateSource(userId, "upload", "uploads", "Uploads", "Uploads");
    const stats = this.app.pipeline.ingest(source, entries, { via: "upload", defaultKind: "document" });
    const itemId = stats.itemIds[0] ?? this.app.db.get<{ id: number }>("SELECT id FROM items WHERE source_id=? AND guid=?", source.id, entries[0]?.guid ?? "")?.id;
    let blobPath: string | null = null;
    let deleteAfter: number | null = null;
    const hours = this.app.cfg.retention.uploadOriginalHours;
    if (file.keepOriginal || hours > 0) {
      fs.mkdirSync(this.dir, { recursive: true });
      blobPath = path.join(this.dir, sha);
      fs.writeFileSync(blobPath, file.data, { mode: 0o600 });
      deleteAfter = file.keepOriginal ? null : now() + hours * 3600_000;
    }
    this.app.db.run(
      "INSERT INTO uploads(user_id, item_id, filename, mime, size, sha256, blob_path, keep_original, delete_after, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      userId,
      itemId ?? null,
      file.filename.slice(0, 255),
      file.mime ?? null,
      file.data.length,
      sha,
      blobPath,
      file.keepOriginal ? 1 : 0,
      deleteAfter,
      now(),
    );
    return { type, itemIds: stats.itemIds, itemId, originalKept: !!blobPath };
  }

  /** Read later: fetch a page, extract the article, store it as a starred private item. */
  async saveUrl(userId: number, url: string): Promise<number | undefined> {
    const res = await this.app.limiter.run(url, () => httpFetch(url, { ...this.app.fetchOptions(), accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" }));
    const html = decodeBody(res.body, res.contentType);
    const art = extractArticle(html, res.url);
    const meta = art?.meta ?? extractPageMeta(parseDom(html), res.url);
    const entry: RawEntry = {
      guid: res.url,
      url: res.url,
      title: art?.title || meta.title || res.url,
      contentHtml: art?.html ?? `<p>${escapeText(meta.description ?? "")}</p>`,
      author: art?.byline ?? meta.author,
      published: meta.published ?? Date.now(),
      imageUrl: meta.image,
      lang: meta.lang,
    };
    const source = this.app.sources.privateSource(userId, "saved", "saved", "Saved pages", "Saved");
    const stats = this.app.pipeline.ingest(source, [entry], { via: "save" });
    const id = stats.itemIds[0] ?? this.app.db.get<{ id: number }>("SELECT id FROM items WHERE source_id=? AND guid=?", source.id, res.url)?.id;
    if (id) this.app.items.setState(userId, [id], { starred: true });
    return id;
  }

  purgeExpired(): number {
    const rows = this.app.db.all<{ id: number; blob_path: string }>(
      "SELECT id, blob_path FROM uploads WHERE blob_path IS NOT NULL AND delete_after IS NOT NULL AND delete_after < ?",
      now(),
    );
    for (const r of rows) {
      fs.rmSync(r.blob_path, { force: true });
      this.app.db.run("UPDATE uploads SET blob_path=NULL WHERE id=?", r.id);
    }
    return rows.length;
  }
}
