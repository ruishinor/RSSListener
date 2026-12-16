/**
 * Tiered, adaptive polling schedule.
 *
 * interval ≈ median gap between recent posts / 4, shortened for popular sources (log of
 * subscriber count), floored by publisher hints (ttl, sy:updatePeriod, Cache-Control,
 * Retry-After), clamped to [5 min, 24 h]. WebSub-backed sources poll only as a safety net.
 * Errors back off exponentially. ±10 % jitter spreads load.
 */

export type Tier = "realtime" | "hot" | "normal" | "cold" | "error";

export const MIN_INTERVAL_S = 5 * 60;
export const MAX_INTERVAL_S = 24 * 3600;

export interface ScheduleInput {
  /** Recent item publish times (ms), any order. */
  recentDates: number[];
  subscribers: number;
  /** Publisher hint floor (seconds). */
  minIntervalS?: number | null;
  websubActive?: boolean;
  errorCount?: number;
  retryAfterMs?: number;
  /** Change-detection / page sources poll on a fixed user-chosen cadence. */
  fixedIntervalS?: number;
}

export interface Schedule {
  intervalS: number;
  tier: Tier;
}

export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function computeSchedule(input: ScheduleInput): Schedule {
  if (input.retryAfterMs && input.retryAfterMs > 0) {
    return { intervalS: Math.min(MAX_INTERVAL_S, Math.max(60, Math.ceil(input.retryAfterMs / 1000))), tier: "error" };
  }
  const errors = input.errorCount ?? 0;
  if (errors > 0) {
    return { intervalS: Math.min(MAX_INTERVAL_S, 5 * 60 * 2 ** Math.min(errors - 1, 10)), tier: "error" };
  }
  if (input.fixedIntervalS) {
    const s = Math.max(MIN_INTERVAL_S, Math.min(MAX_INTERVAL_S, input.fixedIntervalS));
    return { intervalS: s, tier: s <= 15 * 60 ? "hot" : s <= 3600 ? "normal" : "cold" };
  }
  if (input.websubActive) return { intervalS: 6 * 3600, tier: "realtime" };

  const dates = input.recentDates.filter(Number.isFinite).sort((a, b) => b - a).slice(0, 11);
  let interval: number;
  if (dates.length < 2) interval = 3600;
  else {
    const gaps: number[] = [];
    for (let i = 1; i < dates.length; i++) gaps.push(Math.max(0, (dates[i - 1] - dates[i]) / 1000));
    interval = median(gaps) / 4;
    // Stale feeds: if the newest post is old, slow down further.
    const ageS = (Date.now() - dates[0]) / 1000;
    if (ageS > 30 * 86400) interval = Math.max(interval, 12 * 3600);
  }
  interval /= 1 + Math.log2(1 + Math.max(0, input.subscribers - 1)) / 4;
  if (input.minIntervalS) interval = Math.max(interval, input.minIntervalS);
  interval = Math.round(Math.max(MIN_INTERVAL_S, Math.min(MAX_INTERVAL_S, interval)));
  const tier: Tier = interval <= 15 * 60 ? "hot" : interval <= 3600 ? "normal" : "cold";
  return { intervalS: interval, tier };
}

export function withJitter(intervalS: number, ratio = 0.1): number {
  return Math.round(intervalS * (1 - ratio + Math.random() * 2 * ratio));
}
