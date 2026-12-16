import { parseDocument } from "htmlparser2";
import { type AnyNode, Element, isTag, isText, isCDATA, type Document } from "domhandler";
import render from "dom-serializer";

/** Lenient XML parse (htmlparser2 in xmlMode tolerates unclosed tags, bad nesting, etc.). */
export function parseXml(xml: string): Document {
  // Strip characters that are illegal in XML and confuse parsers (common in broken feeds).
  const cleaned = xml.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
  return parseDocument(cleaned, { xmlMode: true, recognizeCDATA: true, decodeEntities: true });
}

export const lname = (name: string): string => {
  const i = name.indexOf(":");
  return (i >= 0 ? name.slice(i + 1) : name).toLowerCase();
};
export const prefixOf = (name: string): string => {
  const i = name.indexOf(":");
  return i >= 0 ? name.slice(0, i).toLowerCase() : "";
};

export function elementChildren(el: Element | Document): Element[] {
  return (el.children as AnyNode[]).filter(isTag) as Element[];
}

/**
 * Find direct children by name. A name with a prefix ("content:encoded") matches exactly
 * (case-insensitive); a bare name matches only unprefixed elements unless `anyPrefix`.
 */
export function kids(el: Element | Document, name: string, anyPrefix = false): Element[] {
  const want = name.toLowerCase();
  const hasPrefix = want.includes(":");
  return elementChildren(el).filter((c) => {
    const n = c.name.toLowerCase();
    if (hasPrefix) return n === want || (prefixOf(n) !== "" && lname(n) === lname(want) && matchNs(prefixOf(n), prefixOf(want)));
    return anyPrefix ? lname(n) === want : n === want;
  });
}

/** Tolerate alternative prefixes publishers use for well-known namespaces. */
function matchNs(actual: string, wanted: string): boolean {
  if (actual === wanted) return true;
  const aliases: Record<string, string[]> = {
    atom: ["atom", "atom10", "a10", "a"],
    media: ["media", "mrss"],
    dc: ["dc", "dcterms"],
    content: ["content"],
    itunes: ["itunes"],
  };
  return (aliases[wanted] ?? []).includes(actual);
}

export function kid(el: Element | Document, ...names: string[]): Element | undefined {
  for (const n of names) {
    const found = kids(el, n)[0];
    if (found) return found;
  }
  return undefined;
}

export function text(el: Element | undefined): string {
  if (!el) return "";
  let out = "";
  const walk = (nodes: AnyNode[]) => {
    for (const n of nodes) {
      if (isText(n)) out += n.data;
      else if (isCDATA(n)) walk(n.children);
      else if (isTag(n)) walk(n.children);
    }
  };
  walk(el.children);
  return out.trim();
}

/**
 * Inner content of an element as an HTML string. Handles escaped HTML (text nodes),
 * CDATA, and raw (unescaped) child markup that malformed feeds embed directly.
 */
export function innerHtml(el: Element | undefined): string {
  if (!el) return "";
  const hasElements = el.children.some((c) => isTag(c));
  if (!hasElements) return text(el);
  return render(el.children, { xmlMode: false, decodeEntities: false, selfClosingTags: true }).trim();
}

export function attr(el: Element | undefined, name: string): string | undefined {
  if (!el) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(el.attribs)) if (k.toLowerCase() === want) return v;
  return undefined;
}

export function textOf(el: Element | Document, ...names: string[]): string {
  return text(kid(el, ...names));
}

export function findAll(root: Element | Document, pred: (e: Element) => boolean, max = Infinity): Element[] {
  const out: Element[] = [];
  const walk = (nodes: AnyNode[]) => {
    for (const n of nodes) {
      if (out.length >= max) return;
      if (isTag(n)) {
        if (pred(n)) out.push(n);
        walk(n.children);
      }
    }
  };
  walk(root.children);
  return out;
}

export { Element };
