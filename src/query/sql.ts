import { tokenize } from "../normalize/text.js";
import { parseDate } from "../normalize/dates.js";
import { type Node, parseRelative } from "./ast.js";

/**
 * Compile a query AST into a SQL predicate over `items i` joined with `user_items ui`.
 * Text terms become FTS5 MATCH subqueries (positive terms inside an AND are merged into
 * one MATCH); filters become plain predicates.
 */
export interface CompiledSql {
  where: string;
  params: Array<string | number>;
}

const FTS_COL: Record<string, string> = { title: "title", author: "author", body: "body", url: "url" };

function ftsToken(t: string): string {
  return `"${t.replace(/"/g, '""')}"`;
}

/** FTS5 expression for a single term node, or null if it has no indexable tokens. */
function ftsTerm(node: Extract<Node, { type: "term" }>): string | null {
  const toks = tokenize(node.value);
  if (!toks.length) return null;
  let expr: string;
  if (toks.length === 1) expr = ftsToken(toks[0]) + (node.prefix ? "*" : "");
  else expr = `${ftsToken(toks.join(" "))}${node.prefix ? "*" : ""}`;
  return node.field ? `${FTS_COL[node.field]} : ${expr}` : expr;
}

export function compileSql(node: Node, userId: number, now = Date.now()): CompiledSql {
  const params: Array<string | number> = [];
  const p = (v: string | number) => {
    params.push(v);
    return "?";
  };
  const ftsIn = (expr: string) => `i.id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ${p(expr)})`;

  function c(n: Node): string {
    switch (n.type) {
      case "all":
        return "1";
      case "and": {
        // Params must be pushed in the same order the placeholders appear in the SQL text,
        // so the merged FTS clause (emitted first) is compiled before the other children.
        const positives: string[] = [];
        for (const ch of n.children) {
          if (ch.type !== "term") continue;
          const e = ftsTerm(ch);
          if (e) positives.push(e);
        }
        const parts: string[] = [];
        if (positives.length) parts.push(ftsIn(positives.join(" AND ")));
        for (const ch of n.children) if (ch.type !== "term") parts.push(c(ch));
        return parts.length ? `(${parts.join(" AND ")})` : "1";
      }
      case "or":
        return `(${n.children.map(c).join(" OR ")})`;
      case "not":
        return `NOT ${c(n.child)}`;
      case "term": {
        const e = ftsTerm(n);
        return e ? ftsIn(e) : "1";
      }
      case "regex": {
        const re = `(?${n.flags.includes("i") ? "i" : ""})${n.pattern}`;
        const col =
          n.field === "title" ? "i.title" : n.field === "author" ? "i.author" : n.field === "url" ? "i.url" : n.field === "body" ? "(SELECT text FROM item_bodies WHERE item_id=i.id)" : "(i.title || ' ' || COALESCE((SELECT text FROM item_bodies WHERE item_id=i.id), ''))";
        return `regexp(${p(re)}, COALESCE(${col}, ''))`;
      }
      case "filter":
        return filter(n.name, n.value);
    }
  }

  function filter(name: string, raw: string): string {
    const v = raw.toLowerCase();
    switch (name) {
      case "feed":
        if (/^\d+$/.test(v)) return `i.source_id = ${p(Number(v))}`;
        return `i.source_id IN (SELECT s.id FROM sources s LEFT JOIN subscriptions sub ON sub.source_id=s.id AND sub.user_id=${p(userId)} WHERE LOWER(COALESCE(sub.title, s.title)) LIKE ${p(`%${v}%`)})`;
      case "folder":
        return `i.source_id IN (SELECT source_id FROM subscriptions WHERE user_id=${p(userId)} AND LOWER(folder) = ${p(v)})`;
      case "tag":
        return `i.id IN (SELECT it.item_id FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE t.user_id=${p(userId)} AND LOWER(t.name)=${p(v)})`;
      case "rule":
        return `i.id IN (SELECT item_id FROM rule_fires WHERE rule_id=${p(Number(v) || 0)})`;
      case "is":
        if (v === "unread") return "ui.read = 0";
        if (v === "read") return "ui.read = 1";
        if (v === "starred" || v === "saved") return "ui.starred = 1";
        if (v === "hidden" || v === "dup" || v === "duplicate") return "ui.hidden = 1";
        return "0";
      case "has":
        if (v === "image") return "i.image_url IS NOT NULL";
        if (v === "audio") return `i.enclosures LIKE '%"type":"audio/%'`;
        if (v === "video") return `(i.kind='video' OR i.enclosures LIKE '%"type":"video/%')`;
        if (v === "enclosure" || v === "media") return `(i.enclosures IS NOT NULL AND i.enclosures != '[]')`;
        return "0";
      case "kind":
        return `i.kind = ${p(v)}`;
      case "lang":
        return `i.lang = ${p(v)}`;
      case "site":
        return `(i.url LIKE ${p(`%://${v}/%`)} OR i.url LIKE ${p(`%.${v}/%`)} OR i.url LIKE ${p(`%://${v}`)})`;
      case "after":
      case "before": {
        const t = parseDate(raw);
        if (t === undefined) return "1";
        return name === "after" ? `i.published_at >= ${p(t)}` : `i.published_at < ${p(t)}`;
      }
      case "newer":
      case "older": {
        const d = parseRelative(raw);
        if (d === undefined) return "1";
        return name === "newer" ? `i.published_at >= ${p(now - d)}` : `i.published_at < ${p(now - d)}`;
      }
    }
    return "1";
  }

  return { where: c(node), params };
}

/** True when the query mentions is:hidden/dup — callers then include hidden items. */
export function mentionsHidden(node: Node): boolean {
  if (node.type === "filter") return node.name === "is" && ["hidden", "dup", "duplicate"].includes(node.value.toLowerCase());
  if (node.type === "and" || node.type === "or") return node.children.some(mentionsHidden);
  if (node.type === "not") return mentionsHidden(node.child);
  return false;
}

/** True when the query contains any free-text or field text term (for relevance ranking). */
export function hasText(node: Node): boolean {
  if (node.type === "term") return true;
  if (node.type === "and" || node.type === "or") return node.children.some(hasText);
  if (node.type === "not") return false;
  return false;
}
