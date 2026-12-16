import { escapeText } from "entities";
import type { RawEntry } from "../core/types.js";
import { parseDom, extractPageMeta } from "../normalize/readability.js";
import { absolutize } from "../normalize/urls.js";
import { cleanTitle, truncate } from "../normalize/text.js";
import { sha256Hex } from "../util/crypto.js";

/**
 * Sources without feeds:
 *  - selectors: user-defined CSS selectors (FreshRSS "HTML+XPath" / Feed43 style)
 *  - auto:      heuristic detection of the main repeated list of article links
 *  - change:    text change detection with diffs (changedetection.io style)
 */

export interface SelectorConfig {
  item: string;
  title?: string;
  link?: string;
  content?: string;
  date?: string;
  image?: string;
  author?: string;
}

export interface WebpageConfig {
  mode?: "auto" | "selectors" | "change";
  /** When set, never use data the page embeds (JSON-LD, Next.js) instead of the visible page. */
  ignoreEmbedded?: boolean;
  selectors?: SelectorConfig;
  preset?: "telegram";
  render?: "http" | "browser";
  /** change mode: restrict to these CSS selectors (comma-separated) */
  changeSelector?: string;
  /** change mode: regexes whose matches are removed before comparing (timestamps, counters) */
  ignore?: string[];
  /** change mode: minimum changed characters to emit an item */
  minChange?: number;
  /** change mode: compare screenshots too (browser renderer only) */
  visual?: boolean;
  visualThreshold?: number;
}

export const PRESETS: Record<string, SelectorConfig> = {
  telegram: {
    item: ".tgme_widget_message_wrap",
    title: ".tgme_widget_message_text",
    content: ".tgme_widget_message_text",
    link: "a.tgme_widget_message_date@href",
    date: "time@datetime",
    image: ".tgme_widget_message_photo_wrap@style",
    author: ".tgme_widget_message_owner_name",
  },
};

/** `selector@attr` → attribute value; plain selector → text (or innerHTML for content). */
function pick(root: Element, spec: string | undefined, as: "text" | "html" = "text"): string | undefined {
  if (!spec) return undefined;
  const [sel, attrName] = spec.split("@");
  const el = sel.trim() ? root.querySelector(sel.trim()) : root;
  if (!el) return undefined;
  if (attrName) {
    const v = el.getAttribute(attrName.trim()) ?? undefined;
    if (v && attrName.trim() === "style") return v.match(/url\(['"]?([^'")]+)['"]?\)/)?.[1];
    return v;
  }
  return as === "html" ? el.innerHTML : (el.textContent ?? "").trim();
}

export function extractWithSelectors(html: string, pageUrl: string, cfg: SelectorConfig): RawEntry[] {
  const doc = parseDom(html);
  const out: RawEntry[] = [];
  for (const node of Array.from(doc.querySelectorAll(cfg.item)).slice(0, 200)) {
    const el = node as Element;
    const link = absolutize(pick(el, cfg.link ?? "a@href"), pageUrl);
    const title = cleanTitle(pick(el, cfg.title ?? "h1, h2, h3, a"));
    const content = pick(el, cfg.content, "html");
    if (!title && !content && !link) continue;
    out.push({
      guid: link ?? sha256Hex(`${title}\n${content ?? ""}`),
      url: link,
      title: title ? truncate(title, 200) : undefined,
      contentHtml: content,
      published: pick(el, cfg.date),
      imageUrl: absolutize(pick(el, cfg.image), pageUrl),
      author: pick(el, cfg.author),
    });
  }
  return out;
}

function signature(el: Element, depth = 4): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let i = 0; cur && i < depth; i++) {
    const cls = (cur.getAttribute("class") ?? "")
      .split(/\s+/)
      .filter((c) => c && !/\d/.test(c))
      .sort()
      .slice(0, 3)
      .join(".");
    parts.unshift(cur.tagName.toLowerCase() + (cls ? "." + cls : ""));
    cur = cur.parentElement;
  }
  return parts.join(">");
}

function insideChrome(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const tag = cur.tagName.toLowerCase();
    if (["nav", "footer", "header", "aside"].includes(tag)) return true;
    const idc = `${cur.getAttribute("id") ?? ""} ${cur.getAttribute("class") ?? ""} ${cur.getAttribute("role") ?? ""}`;
    if (/\b(nav|navbar|menu|footer|sidebar|breadcrumb|pagination|cookie|related|share|social|widget)\b/i.test(idc)) return true;
  }
  return false;
}

/** Find the dominant repeated group of article links on a page. */
export function autoExtract(html: string, pageUrl: string): RawEntry[] {
  const doc = parseDom(html);
  const page = new URL(pageUrl);
  const groups = new Map<string, Element[]>();
  for (const node of Array.from(doc.querySelectorAll("a[href]"))) {
    const a = node as Element;
    const href = a.getAttribute("href") ?? "";
    if (!href || href.startsWith("#") || /^(javascript|mailto|tel):/i.test(href)) continue;
    const abs = absolutize(href, pageUrl);
    if (!abs) continue;
    const text = (a.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text.length < 15 || text.length > 300) continue;
    let target: URL;
    try {
      target = new URL(abs);
    } catch {
      continue;
    }
    if (target.hostname.replace(/^www\./, "") !== page.hostname.replace(/^www\./, "")) continue;
    if (target.pathname === page.pathname || target.pathname === "/") continue;
    if (insideChrome(a)) continue;
    const sig = signature(a);
    const list = groups.get(sig) ?? [];
    list.push(a);
    groups.set(sig, list);
  }
  let best: Element[] = [];
  let bestScore = 0;
  for (const [sig, els] of groups) {
    const uniq = new Set(els.map((e) => e.getAttribute("href")));
    if (uniq.size < 3) continue;
    const avgLen = els.reduce((s, e) => s + (e.textContent ?? "").trim().length, 0) / els.length;
    const heading = /\bh[1-4]\b|article/.test(sig) ? 1.6 : 1;
    const score = uniq.size * Math.sqrt(avgLen) * heading;
    if (score > bestScore) {
      bestScore = score;
      best = els;
    }
  }
  const seen = new Set<string>();
  const entries: RawEntry[] = [];
  for (const a of best) {
    const url = absolutize(a.getAttribute("href"), pageUrl)!;
    if (seen.has(url)) continue;
    seen.add(url);
    // Item container: highest ancestor that contains no other link of the group.
    let container: Element = a;
    for (let cur = a.parentElement; cur && cur !== doc.body; cur = cur.parentElement) {
      if (best.some((o) => o !== a && cur!.contains(o) && o.getAttribute("href") !== a.getAttribute("href"))) break;
      container = cur;
    }
    const title = cleanTitle(a.textContent ?? "");
    const fullText = (container.textContent ?? "").replace(/\s+/g, " ").trim();
    const rest = fullText.replace(title, "").trim();
    const time = container.querySelector("time[datetime]")?.getAttribute("datetime") ?? container.querySelector("time")?.textContent ?? undefined;
    const img = container.querySelector("img");
    entries.push({
      guid: url,
      url,
      title,
      text: rest ? truncate(rest, 500) : undefined,
      published: time ?? undefined,
      imageUrl: absolutize(img?.getAttribute("data-src") ?? img?.getAttribute("src"), pageUrl),
    });
    if (entries.length >= 100) break;
  }
  return entries;
}

// ─── change detection ─────────────────────────────────────────────────────────

export interface ChangeState {
  hash?: string;
  text?: string;
  checkedAt?: number;
  changedAt?: number;
  title?: string;
}

export function pageTextForDiff(html: string, cfg: WebpageConfig): { text: string; title?: string } {
  const doc = parseDom(html);
  const meta = extractPageMeta(doc, "http://x/");
  for (const el of Array.from(doc.querySelectorAll("script, style, noscript, template, svg"))) (el as Element).remove();
  const roots = cfg.changeSelector ? Array.from(doc.querySelectorAll(cfg.changeSelector)) : [doc.body ?? doc.documentElement];
  const blockify = (el: Element) => {
    for (const b of Array.from(el.querySelectorAll("p, div, li, h1, h2, h3, h4, h5, h6, tr, br, section, article, td, th, dt, dd, pre, blockquote")))
      (b as Element).insertAdjacentText?.("beforebegin", "\n");
  };
  let text = roots
    .map((r) => {
      blockify(r as Element);
      return (r as Element).textContent ?? "";
    })
    .join("\n");
  for (const pattern of cfg.ignore ?? []) {
    try {
      text = text.replace(new RegExp(pattern, "gi"), "");
    } catch {
      /* invalid user regex: ignore */
    }
  }
  text = text
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return { text, title: meta.title };
}

export interface DiffLine {
  op: "add" | "del" | "same";
  text: string;
}

/** Line diff via LCS (bounded); falls back to set difference for very large inputs. */
export function diffLines(a: string[], b: string[]): DiffLine[] {
  if (a.length * b.length > 4_000_000) {
    const sa = new Set(a),
      sb = new Set(b);
    return [...a.filter((l) => !sb.has(l)).map((text) => ({ op: "del" as const, text })), ...b.filter((l) => !sa.has(l)).map((text) => ({ op: "add" as const, text }))];
  }
  const n = a.length,
    m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "del", text: a[i++] });
    else out.push({ op: "add", text: b[j++] });
  }
  while (i < n) out.push({ op: "del", text: a[i++] });
  while (j < m) out.push({ op: "add", text: b[j++] });
  return out;
}

export function renderDiff(diff: DiffLine[], context = 2): string {
  const keep = new Set<number>();
  diff.forEach((d, i) => {
    if (d.op !== "same") for (let k = i - context; k <= i + context; k++) keep.add(k);
  });
  const lines: string[] = [];
  let skipped = false;
  diff.forEach((d, i) => {
    if (!keep.has(i)) {
      if (!skipped) lines.push("<li>…</li>");
      skipped = true;
      return;
    }
    skipped = false;
    const t = escapeText(d.text);
    lines.push(d.op === "add" ? `<li><ins>${t}</ins></li>` : d.op === "del" ? `<li><del>${t}</del></li>` : `<li>${t}</li>`);
  });
  return `<ul>${lines.join("")}</ul>`;
}

export interface ChangeResult {
  state: ChangeState;
  entry?: RawEntry;
}

export function detectChange(html: string, pageUrl: string, prev: ChangeState, cfg: WebpageConfig, at = Date.now(), facts: string[] = []): ChangeResult {
  const page = pageTextForDiff(html, cfg);
  const title = page.title;
  // Data the page embeds (price, stock, dates) counts too, unless the user watches one part of the page.
  const text = !cfg.changeSelector && facts.length ? [page.text, ...facts].filter(Boolean).join("\n") : page.text;
  const hash = sha256Hex(text);
  if (!prev.hash) return { state: { hash, text, checkedAt: at, title } };
  if (prev.hash === hash) return { state: { ...prev, checkedAt: at } };
  const diff = diffLines((prev.text ?? "").split("\n"), text.split("\n"));
  const added = diff.filter((d) => d.op === "add");
  const removed = diff.filter((d) => d.op === "del");
  const changedChars = [...added, ...removed].reduce((s, d) => s + d.text.length, 0);
  if (changedChars < (cfg.minChange ?? 1)) {
    // Keep the old baseline so small drifts accumulate until they cross the threshold.
    return { state: { ...prev, checkedAt: at } };
  }
  const name = title ?? prev.title ?? new URL(pageUrl).hostname;
  const headline = added[0]?.text ?? removed[0]?.text ?? "";
  return {
    state: { hash, text, checkedAt: at, changedAt: at, title: name },
    entry: {
      guid: `change:${hash}`,
      url: pageUrl,
      title: `${name}: ${truncate(headline, 90) || "page changed"}`,
      contentHtml: `<p><strong>+${added.length}</strong> added, <strong>−${removed.length}</strong> removed lines.</p>${renderDiff(diff)}`,
      published: at,
      kind: "change",
      meta: { added: added.length, removed: removed.length, changedChars },
    },
  };
}
