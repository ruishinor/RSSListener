/** URL helpers: absolutize, strip tracking parameters, canonicalize for duplicate detection. */

const TRACKING_PARAMS = new Set([
  "fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "yclid", "twclid", "ttclid", "li_fat_id",
  "mc_cid", "mc_eid", "_hsenc", "_hsmi", "__hssc", "__hstc", "__hsfp", "hsctatracking",
  "igshid", "igsh", "ref_src", "ref_url", "_openstat", "oly_anon_id", "oly_enc_id", "rb_clickid",
  "s_cid", "vero_conv", "vero_id", "wickedid", "mkt_tok", "trk", "trkcampaign", "spm", "scid",
  "sc_campaign", "sc_channel", "sc_content", "sc_medium", "sc_outcome", "sc_geo", "sc_country",
  "cmpid", "ncid", "at_medium", "at_campaign", "at_custom1", "at_custom2", "at_custom3", "at_custom4",
  "ito", "ns_mchannel", "ns_campaign", "ns_source", "ns_linkname", "ns_fee", "pk_campaign", "pk_kwd",
  "piwik_campaign", "piwik_kwd", "mtm_campaign", "mtm_source", "mtm_medium", "mtm_content",
  "ga_source", "ga_medium", "ga_campaign", "ga_content", "ga_term", "share", "smid", "sr_share",
  "guccounter", "guce_referrer", "guce_referrer_sig", "__twitter_impression", "rss", "rss_id",
  "utm",
]);

export function isTrackingParam(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith("utm_") || n.startsWith("stm_") || TRACKING_PARAMS.has(n);
}

export function absolutize(url: string | undefined | null, base?: string | null): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed, base ?? undefined).toString();
  } catch {
    return undefined;
  }
}

/** Remove tracking params, keep everything else (display/click URL). */
export function stripTracking(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return url;
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (isTrackingParam(k)) {
        u.searchParams.delete(k);
        changed = true;
      }
    }
    // Fragments like #utm_source=… or #xtor=RSS-1 are also tracking.
    if (/^#(utm_|xtor=|ref=|rss)/i.test(u.hash)) {
      u.hash = "";
      changed = true;
    }
    return changed ? u.toString() : url;
  } catch {
    return url;
  }
}

/**
 * Canonical form used only for equality checks: https, lowercase host without www,
 * no default port, no fragment, no tracking params, sorted query, no trailing slash,
 * AMP/mobile variants collapsed.
 */
export function canonicalUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(stripTracking(url));
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    let host = u.hostname.toLowerCase().replace(/^(www|m|mobile|amp)\./, "");
    host = host.replace(/\.$/, "");
    let path = u.pathname.replace(/\/+/g, "/");
    path = path.replace(/\/(amp|amp\.html)$/i, "").replace(/\.amp$/i, "");
    if (path.length > 1) path = path.replace(/\/$/, "");
    path = path.replace(/\/index\.(html?|php)$/i, "") || "/";
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !isTrackingParam(k) && k.toLowerCase() !== "amp")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const query = params.length ? "?" + params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&") : "";
    return `https://${host}${path}${query}`;
  } catch {
    return undefined;
  }
}

export function hostOf(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Key used to dedupe shared sources: same URL modulo scheme/trailing slash/fragment. */
export function sourceKeyUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    let s = u.toString();
    s = s.replace(/^https?:\/\//i, "").replace(/\/$/, "");
    return s.toLowerCase().startsWith("www.") ? s.slice(4) : s;
  } catch {
    return url;
  }
}
