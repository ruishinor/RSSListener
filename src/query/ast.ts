/**
 * One query language for search, rules, keyword monitors, output feeds and digests.
 *
 *   climate "carbon tax" -opinion (eu OR europe) title:policy author:smith
 *   feed:12 folder:Tech tag:later #later is:unread is:starred has:audio has:image
 *   kind:podcast lang:de site:nytimes.com newer:7d older:30d after:2026-01-01 before:2026-02-01
 *   /regex/i  title:/^breaking/i  climat*
 */

export type TextField = "title" | "author" | "body" | "url";
export type FilterName =
  | "feed" | "folder" | "tag" | "is" | "has" | "kind" | "lang" | "site"
  | "before" | "after" | "newer" | "older" | "rule";

export type Node =
  | { type: "and"; children: Node[] }
  | { type: "or"; children: Node[] }
  | { type: "not"; child: Node }
  | { type: "term"; field?: TextField; value: string; phrase: boolean; prefix: boolean }
  | { type: "regex"; field?: TextField; pattern: string; flags: string }
  | { type: "filter"; name: FilterName; value: string }
  | { type: "all" };

const TEXT_FIELDS: Record<string, TextField> = {
  title: "title", intitle: "title", author: "author", inauthor: "author", by: "author",
  body: "body", text: "body", content: "body", url: "url", inurl: "url", link: "url",
};
const FILTERS = new Set<FilterName>(["feed", "folder", "tag", "is", "has", "kind", "lang", "site", "before", "after", "newer", "older", "rule"]);
const FILTER_ALIASES: Record<string, FilterName> = { source: "feed", label: "tag", type: "kind", domain: "site", since: "after", until: "before" };

export class QueryError extends Error {}

type Tok =
  | { t: "lp" }
  | { t: "rp" }
  | { t: "or" }
  | { t: "and" }
  | { t: "not" }
  | { t: "word"; v: string; field?: string; quoted: boolean }
  | { t: "regex"; pattern: string; flags: string; field?: string };

function lex(input: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const s = input;
  const readQuoted = (): string => {
    i++; // opening quote
    let out = "";
    while (i < s.length && s[i] !== '"') {
      if (s[i] === "\\" && i + 1 < s.length) i++;
      out += s[i++];
    }
    i++; // closing quote (or end)
    return out;
  };
  const readRegex = (): { pattern: string; flags: string } => {
    i++;
    let pattern = "";
    while (i < s.length && s[i] !== "/") {
      if (s[i] === "\\" && i + 1 < s.length) pattern += s[i++];
      pattern += s[i++];
    }
    i++;
    let flags = "";
    while (i < s.length && /[imsu]/.test(s[i])) flags += s[i++];
    return { pattern, flags };
  };
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "(") {
      toks.push({ t: "lp" });
      i++;
      continue;
    }
    if (c === ")") {
      toks.push({ t: "rp" });
      i++;
      continue;
    }
    if (c === "-" && i + 1 < s.length && !/\s/.test(s[i + 1]) && (toks.length === 0 || i === 0 || /[\s(]/.test(s[i - 1]))) {
      toks.push({ t: "not" });
      i++;
      continue;
    }
    if (c === '"') {
      toks.push({ t: "word", v: readQuoted(), quoted: true });
      continue;
    }
    if (c === "/") {
      const r = readRegex();
      toks.push({ t: "regex", ...r });
      continue;
    }
    if (c === "#" && i + 1 < s.length && /[\p{L}\p{N}_-]/u.test(s[i + 1])) {
      i++;
      let v = "";
      while (i < s.length && !/[\s()]/.test(s[i])) v += s[i++];
      toks.push({ t: "word", v, field: "tag", quoted: false });
      continue;
    }
    let word = "";
    while (i < s.length && !/[\s()"]/.test(s[i])) {
      word += s[i++];
      if (word.endsWith(":") && i < s.length && (s[i] === '"' || s[i] === "/")) break;
    }
    const m = word.match(/^([a-zA-Z]+):(.*)$/);
    if (m && (TEXT_FIELDS[m[1].toLowerCase()] || FILTERS.has(m[1].toLowerCase() as FilterName) || FILTER_ALIASES[m[1].toLowerCase()])) {
      const field = m[1].toLowerCase();
      if (m[2] === "" && s[i] === '"') toks.push({ t: "word", v: readQuoted(), field, quoted: true });
      else if (m[2] === "" && s[i] === "/") toks.push({ t: "regex", ...readRegex(), field });
      else toks.push({ t: "word", v: m[2], field, quoted: false });
      continue;
    }
    if (word === "OR" || word === "|") toks.push({ t: "or" });
    else if (word === "AND" || word === "&") toks.push({ t: "and" });
    else if (word === "NOT") toks.push({ t: "not" });
    else if (word) toks.push({ t: "word", v: word, quoted: false });
  }
  return toks;
}

export function parseQuery(input: string): Node {
  const toks = lex(input ?? "");
  let pos = 0;
  const peek = () => toks[pos];

  function parseOr(): Node {
    const children = [parseAnd()];
    while (peek()?.t === "or") {
      pos++;
      children.push(parseAnd());
    }
    return children.length === 1 ? children[0] : { type: "or", children };
  }
  function parseAnd(): Node {
    const children: Node[] = [];
    for (;;) {
      const t = peek();
      if (!t || t.t === "rp" || t.t === "or") break;
      if (t.t === "and") {
        pos++;
        continue;
      }
      children.push(parseUnary());
    }
    if (!children.length) return { type: "all" };
    return children.length === 1 ? children[0] : { type: "and", children };
  }
  function parseUnary(): Node {
    const t = peek();
    if (t?.t === "not") {
      pos++;
      return { type: "not", child: parseUnary() };
    }
    return parsePrimary();
  }
  function parsePrimary(): Node {
    const t = toks[pos++];
    if (!t) throw new QueryError("unexpected end of query");
    if (t.t === "lp") {
      const n = parseOr();
      if (peek()?.t === "rp") pos++;
      return n;
    }
    if (t.t === "regex") {
      try {
        new RegExp(t.pattern, t.flags);
      } catch {
        throw new QueryError(`invalid regular expression /${t.pattern}/`);
      }
      return { type: "regex", field: t.field ? TEXT_FIELDS[t.field] : undefined, pattern: t.pattern, flags: t.flags };
    }
    if (t.t === "word") {
      const f = t.field;
      if (f && (FILTERS.has(f as FilterName) || FILTER_ALIASES[f])) {
        return { type: "filter", name: (FILTER_ALIASES[f] ?? f) as FilterName, value: t.v };
      }
      const prefix = !t.quoted && t.v.endsWith("*") && t.v.length > 1;
      const value = prefix ? t.v.slice(0, -1) : t.v;
      return { type: "term", field: f ? TEXT_FIELDS[f] : undefined, value, phrase: t.quoted, prefix };
    }
    if (t.t === "rp") throw new QueryError("unbalanced ')'");
    throw new QueryError("unexpected operator");
  }

  const ast = parseOr();
  if (pos < toks.length) {
    // Stray ')' etc.: fold the remainder in with AND.
    const rest = parseQuery(toks.slice(pos).map(stringifyTok).join(" "));
    return { type: "and", children: [ast, rest] };
  }
  return simplify(ast);
}

function stringifyTok(t: Tok): string {
  switch (t.t) {
    case "lp":
      return "(";
    case "rp":
      return "";
    case "or":
      return "OR";
    case "and":
      return "AND";
    case "not":
      return "-";
    case "regex":
      return `${t.field ? t.field + ":" : ""}/${t.pattern}/${t.flags}`;
    case "word":
      return `${t.field ? t.field + ":" : ""}${t.quoted ? `"${t.v}"` : t.v}`;
  }
}

function simplify(n: Node): Node {
  if (n.type === "and" || n.type === "or") {
    const kids = n.children.map(simplify).filter((c) => !(c.type === "all" && n.type === "and"));
    const flat: Node[] = [];
    for (const k of kids) {
      if (k.type === n.type) flat.push(...k.children);
      else flat.push(k);
    }
    if (!flat.length) return { type: "all" };
    return flat.length === 1 ? flat[0] : { type: n.type, children: flat };
  }
  if (n.type === "not") return { type: "not", child: simplify(n.child) };
  return n;
}

/** Duration like 7d, 12h, 2w, 30m → milliseconds. */
export function parseRelative(v: string): number | undefined {
  const m = v.trim().match(/^(\d+)\s*([mhdwy])$/i);
  if (!m) return undefined;
  const mult: Record<string, number> = { m: 60_000, h: 3600_000, d: 86400_000, w: 7 * 86400_000, y: 365 * 86400_000 };
  return Number(m[1]) * mult[m[2].toLowerCase()];
}
