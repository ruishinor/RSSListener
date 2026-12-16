import { parseDocument } from "htmlparser2";
import { type AnyNode, isTag, isText, isCDATA } from "domhandler";
import { decodeHTML } from "entities";

const BLOCK = new Set([
  "p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "tr",
  "table", "section", "article", "header", "footer", "figure", "figcaption", "hr", "dd", "dt", "dl", "aside",
]);
const SKIP = new Set(["script", "style", "noscript", "template", "head", "title", "svg", "math"]);

/** HTML → readable plain text with paragraph breaks. */
export function htmlToText(html: string): string {
  if (!html) return "";
  const doc = parseDocument(html, { decodeEntities: true });
  const parts: string[] = [];
  const walk = (nodes: AnyNode[]) => {
    for (const n of nodes) {
      if (isText(n)) parts.push(n.data);
      else if (isCDATA(n)) walk(n.children);
      else if (isTag(n)) {
        if (SKIP.has(n.name)) continue;
        const block = BLOCK.has(n.name);
        if (block) parts.push("\n");
        walk(n.children);
        if (block) parts.push("\n");
      }
    }
  };
  walk(doc.children);
  return parts
    .join("")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Titles: decode (possibly double-encoded) entities, strip markup, collapse whitespace. */
export function cleanTitle(raw: string | undefined): string {
  if (!raw) return "";
  let s = raw;
  for (let i = 0; i < 2 && /&(#\d+|#x[0-9a-f]+|[a-z]+);/i.test(s); i++) s = decodeHTML(s);
  // Strip only real inline markup; keep literal text such as "<Feed>" or "a < b".
  if (/<\/?(a|b|i|em|strong|span|br|p|img|sup|sub|code|abbr|small|big|u|s|q|cite|mark|font|div|time|wbr)\b[^>]*>/i.test(s)) s = htmlToText(s);
  return s.replace(/\s+/g, " ").trim();
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,.;:–-]+$/, "") + "…";
}

export function wordCount(text: string): number {
  const cjk = (text.match(/[぀-ヿ㐀-鿿가-힯]/g) ?? []).length;
  const words = (text.replace(/[぀-ヿ㐀-鿿가-힯]/g, " ").match(/[\p{L}\p{N}]+/gu) ?? []).length;
  return words + Math.round(cjk / 2);
}

/**
 * Tokenizer compatible with SQLite FTS5 `unicode61 remove_diacritics 2`: lowercase,
 * diacritics folded, split on anything that is not a letter or digit.
 */
export function tokenize(text: string): string[] {
  return (
    text
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

const STOPWORDS: Record<string, string[]> = {
  en: ["the", "and", "of", "to", "is", "in", "that", "it", "for", "was", "with", "you", "this", "are", "on", "have", "be", "not"],
  de: ["der", "die", "und", "das", "ist", "nicht", "ein", "zu", "den", "mit", "sich", "auch", "auf", "für", "von", "dem", "eine", "wird"],
  fr: ["le", "la", "les", "et", "des", "est", "une", "du", "que", "pour", "dans", "qui", "pas", "sur", "au", "avec", "sont", "cette"],
  es: ["el", "la", "de", "que", "los", "las", "y", "en", "por", "una", "con", "para", "del", "se", "es", "como", "más", "pero"],
  it: ["il", "di", "che", "la", "per", "un", "una", "sono", "non", "con", "del", "della", "gli", "anche", "più", "nel", "questo", "è"],
  pt: ["o", "a", "que", "de", "não", "uma", "os", "para", "com", "do", "da", "em", "se", "mais", "por", "como", "mas", "foi"],
  nl: ["de", "het", "een", "en", "van", "is", "dat", "niet", "op", "te", "zijn", "voor", "met", "die", "ook", "maar", "wordt", "naar"],
  sv: ["och", "att", "det", "som", "en", "på", "är", "av", "för", "med", "till", "den", "inte", "har", "jag", "om", "ett", "var"],
  da: ["og", "at", "det", "som", "en", "på", "er", "af", "for", "med", "til", "den", "ikke", "har", "jeg", "om", "et", "var"],
  no: ["og", "at", "det", "som", "en", "på", "er", "av", "for", "med", "til", "den", "ikke", "har", "jeg", "om", "ble", "var"],
  fi: ["ja", "on", "ei", "se", "että", "oli", "hän", "mutta", "kun", "niin", "myös", "tai", "sen", "ovat", "joka", "mikä", "kuin", "olla"],
  pl: ["i", "w", "nie", "na", "się", "z", "jest", "do", "że", "to", "jak", "ale", "co", "po", "od", "tak", "przez", "dla"],
  cs: ["a", "se", "na", "je", "že", "v", "to", "s", "z", "do", "jako", "ale", "pro", "by", "jsou", "jeho", "které", "také"],
  tr: ["ve", "bir", "bu", "da", "de", "için", "ile", "çok", "daha", "olan", "gibi", "ama", "en", "değil", "olarak", "kadar", "sonra", "ne"],
  id: ["yang", "dan", "di", "ini", "itu", "dengan", "untuk", "tidak", "dari", "dalam", "akan", "pada", "juga", "ke", "ada", "oleh", "bisa", "atau"],
  ro: ["și", "în", "de", "la", "cu", "nu", "este", "pe", "care", "un", "o", "mai", "din", "pentru", "sunt", "ca", "dar", "fost"],
  hu: ["a", "az", "és", "hogy", "nem", "is", "egy", "van", "meg", "de", "már", "csak", "mint", "ez", "volt", "még", "kell", "lesz"],
};
const STOP_SETS = Object.fromEntries(Object.entries(STOPWORDS).map(([k, v]) => [k, new Set(v)]));

/** Lightweight language detection: script ranges first, then stopword scoring for Latin text. */
export function detectLanguage(text: string): string | undefined {
  const sample = text.slice(0, 3000);
  if (sample.length < 20) return undefined;
  const count = (re: RegExp) => (sample.match(re) ?? []).length;
  const letters = count(/\p{L}/gu) || 1;
  const scripts: Array<[string, number]> = [
    ["ja", count(/[぀-ヿ]/g) * 3],
    ["zh", count(/[一-鿿]/g)],
    ["ko", count(/[가-힯]/g)],
    ["ru", count(/[Ѐ-ӿ]/g)],
    ["ar", count(/[؀-ۿ]/g)],
    ["he", count(/[֐-׿]/g)],
    ["el", count(/[Ͱ-Ͽ]/g)],
    ["th", count(/[฀-๿]/g)],
    ["hi", count(/[ऀ-ॿ]/g)],
  ];
  scripts.sort((a, b) => b[1] - a[1]);
  if (scripts[0][1] / letters > 0.3) {
    const lang = scripts[0][0];
    if (lang === "ru" && /[іїєґ]/i.test(sample)) return "uk";
    if (lang === "ar" && /[پچژگ]/.test(sample)) return "fa";
    if (lang === "zh" && count(/[぀-ヿ]/g) > 0) return "ja";
    return lang;
  }
  const tokens = sample.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  if (tokens.length < 5) return undefined;
  let best: string | undefined;
  let bestScore = 0;
  let second = 0;
  for (const [lang, set] of Object.entries(STOP_SETS)) {
    let s = 0;
    for (const t of tokens) if (set.has(t)) s++;
    if (s > bestScore) {
      second = bestScore;
      bestScore = s;
      best = lang;
    } else if (s > second) second = s;
  }
  if (!best || bestScore < 2 || bestScore / tokens.length < 0.05) return undefined;
  if (bestScore - second < 2 && bestScore < 1.3 * second) return undefined;
  return best;
}

export function normalizeLang(lang: string | undefined | null): string | undefined {
  if (!lang) return undefined;
  const m = lang.trim().toLowerCase().match(/^([a-z]{2,3})(?:[-_]|$)/);
  return m?.[1];
}
