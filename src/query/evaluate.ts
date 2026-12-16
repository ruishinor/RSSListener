import { tokenize } from "../normalize/text.js";
import { parseDate } from "../normalize/dates.js";
import { hostOf } from "../normalize/urls.js";
import { type Node, type TextField, parseRelative } from "./ast.js";

/** The view of an item that rules/monitors are evaluated against (in memory, before/at ingest). */
export interface EvalItem {
  id?: number;
  title: string;
  author?: string;
  text: string;
  url?: string;
  sourceId: number;
  sourceTitle?: string;
  folder?: string | null;
  tags?: string[];
  kind: string;
  lang?: string;
  publishedAt: number;
  imageUrl?: string;
  enclosureTypes?: string[];
  read?: boolean;
  starred?: boolean;
  hidden?: boolean;
  matchedRules?: number[];
}

/** Lazily tokenized fields; shared across all rule evaluations for one item. */
export class ItemTokens {
  private cache = new Map<string, string[]>();
  private sets = new Map<string, Set<string>>();
  constructor(readonly item: EvalItem) {}
  field(f: TextField | "any"): string[] {
    let t = this.cache.get(f);
    if (!t) {
      const it = this.item;
      const src =
        f === "title" ? it.title : f === "author" ? (it.author ?? "") : f === "body" ? it.text : f === "url" ? (it.url ?? "") : `${it.title}\n${it.author ?? ""}\n${it.text}\n${it.url ?? ""}`;
      t = tokenize(src);
      this.cache.set(f, t);
    }
    return t;
  }
  set(f: TextField | "any"): Set<string> {
    let s = this.sets.get(f);
    if (!s) {
      s = new Set(this.field(f));
      this.sets.set(f, s);
    }
    return s;
  }
  raw(f: TextField | undefined): string {
    const it = this.item;
    if (f === "title") return it.title;
    if (f === "author") return it.author ?? "";
    if (f === "url") return it.url ?? "";
    if (f === "body") return it.text;
    return `${it.title}\n${it.text}`;
  }
}

function containsSequence(hay: string[], needle: string[]): boolean {
  if (!needle.length) return true;
  outer: for (let i = 0; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

const regexCache = new Map<string, RegExp>();
function getRegex(pattern: string, flags: string): RegExp {
  const key = `${flags}/${pattern}`;
  let r = regexCache.get(key);
  if (!r) {
    r = new RegExp(pattern, flags.replace(/[gy]/g, ""));
    if (regexCache.size > 5000) regexCache.clear();
    regexCache.set(key, r);
  }
  return r;
}

export function evaluate(node: Node, tk: ItemTokens, now = Date.now()): boolean {
  const item = tk.item;
  switch (node.type) {
    case "all":
      return true;
    case "and":
      return node.children.every((c) => evaluate(c, tk, now));
    case "or":
      return node.children.some((c) => evaluate(c, tk, now));
    case "not":
      return !evaluate(node.child, tk, now);
    case "term": {
      const needle = tokenize(node.value);
      if (!needle.length) return true;
      const field = node.field ?? "any";
      if (node.prefix) {
        const last = needle[needle.length - 1];
        const hay = tk.field(field);
        if (needle.length === 1) return hay.some((t) => t.startsWith(last));
        // phrase with trailing prefix
        for (let i = 0; i <= hay.length - needle.length; i++) {
          let ok = true;
          for (let j = 0; j < needle.length - 1; j++) if (hay[i + j] !== needle[j]) ok = false;
          if (ok && hay[i + needle.length - 1].startsWith(last)) return true;
        }
        return false;
      }
      if (needle.length === 1) return tk.set(field).has(needle[0]);
      return containsSequence(tk.field(field), needle);
    }
    case "regex":
      try {
        return getRegex(node.pattern, node.flags).test(tk.raw(node.field));
      } catch {
        return false;
      }
    case "filter":
      return evalFilter(node.name, node.value, item, now);
  }
}

function evalFilter(name: string, rawValue: string, item: EvalItem, now: number): boolean {
  const value = rawValue.toLowerCase();
  switch (name) {
    case "feed":
      return /^\d+$/.test(value) ? item.sourceId === Number(value) : (item.sourceTitle ?? "").toLowerCase().includes(value);
    case "folder":
      return (item.folder ?? "").toLowerCase() === value;
    case "tag":
      return (item.tags ?? []).some((t) => t.toLowerCase() === value);
    case "rule":
      return (item.matchedRules ?? []).includes(Number(value));
    case "is":
      if (value === "unread") return !item.read;
      if (value === "read") return !!item.read;
      if (value === "starred" || value === "saved") return !!item.starred;
      if (value === "hidden" || value === "dup" || value === "duplicate") return !!item.hidden;
      return false;
    case "has": {
      const types = item.enclosureTypes ?? [];
      if (value === "image") return !!item.imageUrl;
      if (value === "audio") return types.some((t) => t.startsWith("audio"));
      if (value === "video") return item.kind === "video" || types.some((t) => t.startsWith("video"));
      if (value === "enclosure" || value === "media") return types.length > 0;
      return false;
    }
    case "kind":
      return item.kind === value;
    case "lang":
      return (item.lang ?? "") === value;
    case "site": {
      const host = hostOf(item.url) ?? "";
      return host === value || host.endsWith("." + value);
    }
    case "after":
    case "before": {
      const t = parseDate(rawValue);
      if (t === undefined) return true;
      return name === "after" ? item.publishedAt >= t : item.publishedAt < t;
    }
    case "newer":
    case "older": {
      const d = parseRelative(rawValue);
      if (d === undefined) return true;
      return name === "newer" ? item.publishedAt >= now - d : item.publishedAt < now - d;
    }
  }
  return false;
}
