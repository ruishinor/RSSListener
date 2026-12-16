/** Robust date parsing for the many broken date formats found in feeds. */

const TZ: Record<string, string> = {
  UT: "+0000", UTC: "+0000", GMT: "+0000", Z: "+0000", WET: "+0000", BST: "+0100", CET: "+0100", MET: "+0100",
  CEST: "+0200", MEST: "+0200", EET: "+0200", EEST: "+0300", MSK: "+0300", IST: "+0530", SGT: "+0800",
  HKT: "+0800", JST: "+0900", KST: "+0900", AEST: "+1000", AEDT: "+1100", NZST: "+1200", NZDT: "+1300",
  EST: "-0500", EDT: "-0400", CST: "-0600", CDT: "-0500", MST: "-0700", MDT: "-0600", PST: "-0800",
  PDT: "-0700", AKST: "-0900", AKDT: "-0800", HST: "-1000", AST: "-0400", ADT: "-0300", NST: "-0330",
};

const MONTHS: Record<string, string> = {
  jan: "Jan", janv: "Jan", januar: "Jan", ene: "Jan", gen: "Jan",
  feb: "Feb", fev: "Feb", fév: "Feb", févr: "Feb", februar: "Feb",
  mar: "Mar", mär: "Mar", mars: "Mar", märz: "Mar", marz: "Mar",
  apr: "Apr", avr: "Apr", abr: "Apr", april: "Apr",
  may: "May", mai: "May", mag: "May", mayo: "May",
  jun: "Jun", juin: "Jun", juni: "Jun", giu: "Jun",
  jul: "Jul", juil: "Jul", juli: "Jul", lug: "Jul",
  aug: "Aug", août: "Aug", ago: "Aug", aout: "Aug",
  sep: "Sep", sept: "Sep", set: "Sep",
  oct: "Oct", okt: "Oct", ott: "Oct",
  nov: "Nov", dec: "Dec", dez: "Dec", déc: "Dec", dic: "Dec",
};

export function parseDate(input: string | number | Date | undefined | null): number | undefined {
  if (input === undefined || input === null || input === "") return undefined;
  if (input instanceof Date) return Number.isFinite(input.getTime()) ? input.getTime() : undefined;
  if (typeof input === "number") return input < 1e12 ? input * 1000 : input;
  let s = String(input).trim();
  if (!/\d/.test(s)) return undefined;
  if (/^\d{9,13}$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  // ISO-ish: "2024-01-02 03:04:05" → add T; missing zone → UTC.
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(Z|[+-]\d{2}:?\d{2}|[A-Z]{2,5})?)?$/i);
  if (iso) {
    const [, y, mo, d, h = "0", mi = "0", se = "0", zone] = iso;
    let offset = "Z";
    if (zone) {
      if (/^z$/i.test(zone)) offset = "Z";
      else if (/^[+-]/.test(zone)) offset = zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
      else if (TZ[zone.toUpperCase()]) {
        const tz = TZ[zone.toUpperCase()];
        offset = `${tz.slice(0, 3)}:${tz.slice(3)}`;
      }
    }
    const t = Date.parse(
      `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}T${h.padStart(2, "0")}:${mi}:${se.padStart(2, "0")}${offset}`,
    );
    if (Number.isFinite(t)) return t;
  }
  const direct = Date.parse(s);
  if (Number.isFinite(direct) && /[+-]\d{2}:?\d{2}|Z|GMT|UTC|UT\b/i.test(s)) return direct;
  // RFC 822 cleanup: drop weekday, translate month names & zone abbreviations, fix 2-digit years.
  s = s
    .replace(/^[A-Za-zÀ-ÿ]{2,9}\.?,?\s+/, "")
    .replace(/(\d)(st|nd|rd|th)\b/gi, "$1")
    .replace(/\s+/g, " ");
  s = s.replace(/\b([A-Za-zÀ-ÿ]{3,9})\.?\b/g, (m, w: string) => {
    const k = w.toLowerCase();
    if (MONTHS[k]) return MONTHS[k];
    if (MONTHS[k.slice(0, 4)]) return MONTHS[k.slice(0, 4)];
    if (MONTHS[k.slice(0, 3)] && k.length > 3) return MONTHS[k.slice(0, 3)];
    const tz = TZ[w.toUpperCase()];
    return tz ?? m;
  });
  s = s.replace(/^(\d{1,2} [A-Z][a-z]{2}) (\d{2}) /, (_, a, yy) => `${a} ${Number(yy) > 50 ? "19" : "20"}${yy} `);
  // "+0000" must be separated; "12:00:00+0000" → "12:00:00 +0000"
  s = s.replace(/(\d{2}:\d{2}(?::\d{2})?)([+-]\d{4})$/, "$1 $2");
  if (!/\d{4}/.test(s)) return undefined;
  const t = Date.parse(/[+-]\d{4}$|GMT|UTC/.test(s) ? s : `${s} +0000`);
  if (Number.isFinite(t)) return t;
  return Number.isFinite(direct) ? direct : undefined;
}
