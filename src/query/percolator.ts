import { tokenize } from "../normalize/text.js";
import type { Node } from "./ast.js";

/**
 * Reverse search for standing queries (rules & monitors). For each query we extract a small
 * set of "anchor" tokens such that any matching item must contain at least one of them.
 * Rules without anchors (pure filters, negations, regexes) are evaluated for every item.
 * Same idea as the Elasticsearch percolator / Lucene Monitor presearcher.
 */

export function anchors(node: Node): Set<string> | null {
  switch (node.type) {
    case "term": {
      if (node.prefix) return null;
      const toks = tokenize(node.value);
      if (!toks.length) return null;
      // Longest token is usually the most selective.
      const best = toks.reduce((a, b) => (b.length > a.length ? b : a));
      return new Set([best]);
    }
    case "and": {
      let best: Set<string> | null = null;
      let bestScore = Infinity;
      for (const c of node.children) {
        const a = anchors(c);
        if (!a) continue;
        // Fewer anchors = fewer candidates; longer tokens are rarer.
        const avgLen = [...a].reduce((s, t) => s + t.length, 0) / a.size;
        const score = a.size * 10 - avgLen;
        if (score < bestScore) {
          best = a;
          bestScore = score;
        }
      }
      return best;
    }
    case "or": {
      const out = new Set<string>();
      for (const c of node.children) {
        const a = anchors(c);
        if (!a) return null;
        for (const t of a) out.add(t);
      }
      return out;
    }
    default:
      return null; // not, regex, filter, all
  }
}

export class Percolator<K> {
  private byToken = new Map<string, Set<K>>();
  private always = new Set<K>();
  private size = 0;

  add(key: K, ast: Node): void {
    const a = anchors(ast);
    this.size++;
    if (!a || !a.size) {
      this.always.add(key);
      return;
    }
    for (const t of a) {
      let s = this.byToken.get(t);
      if (!s) this.byToken.set(t, (s = new Set()));
      s.add(key);
    }
  }

  get total(): number {
    return this.size;
  }

  candidates(itemTokens: Set<string>): Set<K> {
    const out = new Set(this.always);
    if (itemTokens.size < this.byToken.size) {
      for (const t of itemTokens) {
        const s = this.byToken.get(t);
        if (s) for (const k of s) out.add(k);
      }
    } else {
      for (const [t, s] of this.byToken) if (itemTokens.has(t)) for (const k of s) out.add(k);
    }
    return out;
  }
}
