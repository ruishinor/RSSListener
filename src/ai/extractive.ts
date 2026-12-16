import { tokenize } from "../normalize/text.js";

/**
 * Built-in, zero-cost, fully local summarizer (TextRank-style). Always available as the
 * last link of the provider chain so summaries work without any model or API key.
 */

const STOP = new Set(
  "a an and are as at be been but by for from had has have he her his i if in into is it its me my no not of on or our she so than that the their them then there these they this to too us was we were what when which who why will with you your".split(" "),
);

export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?。！？])\s+(?=[A-Z0-9"“'‘(\p{Lu}\p{Lo}])/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 25 && s.length < 600);
}

export function summarizeExtractive(text: string, maxSentences = 3): string {
  const sentences = splitSentences(text).slice(0, 150);
  if (sentences.length <= maxSentences) return sentences.join(" ");
  const bags = sentences.map((s) => {
    const m = new Map<string, number>();
    for (const t of tokenize(s)) if (!STOP.has(t) && t.length > 2) m.set(t, (m.get(t) ?? 0) + 1);
    return m;
  });
  const df = new Map<string, number>();
  for (const b of bags) for (const t of b.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const n = sentences.length;
  const vec = bags.map((b) => {
    const v = new Map<string, number>();
    let norm = 0;
    for (const [t, tf] of b) {
      const w = tf * Math.log(1 + n / (df.get(t) ?? 1));
      v.set(t, w);
      norm += w * w;
    }
    return { v, norm: Math.sqrt(norm) || 1 };
  });
  const sim = (a: (typeof vec)[number], b: (typeof vec)[number]) => {
    let dot = 0;
    for (const [t, w] of a.v) dot += w * (b.v.get(t) ?? 0);
    return dot / (a.norm * b.norm);
  };
  const W = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : sim(vec[i], vec[j]))));
  const outSum = W.map((row) => row.reduce((s, x) => s + x, 0) || 1);
  let score = new Array(n).fill(1 / n);
  for (let iter = 0; iter < 30; iter++) {
    const next = new Array(n).fill((1 - 0.85) / n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (W[j][i]) next[i] += (0.85 * W[j][i] * score[j]) / outSum[j];
    score = next;
  }
  // Lead bias: news puts key facts first.
  const ranked = score.map((s, i) => ({ i, s: s * (1 + 0.5 / (1 + i)) })).sort((a, b) => b.s - a.s);
  return ranked
    .slice(0, maxSentences)
    .map((r) => r.i)
    .sort((a, b) => a - b)
    .map((i) => sentences[i])
    .join(" ");
}
