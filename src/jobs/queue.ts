import os from "node:os";
import { Db, now, parseJson } from "../db/db.js";
import { log } from "../log.js";
import { metrics } from "../metrics.js";

export interface Job<P = Record<string, unknown>> {
  id: number;
  kind: string;
  payload: P;
  attempts: number;
  maxAttempts: number;
  priority: number;
}

export interface EnqueueOptions {
  delayMs?: number;
  runAt?: number;
  priority?: number;
  /** While a job with this key is pending/running, further enqueues are ignored. */
  dedupeKey?: string;
  maxAttempts?: number;
}

/** Throw from a handler to put the job back without consuming an attempt. */
export class Reschedule extends Error {
  constructor(readonly delayMs: number) {
    super(`reschedule in ${delayMs}ms`);
  }
}

/** Throw from a handler to fail permanently (no retries). */
export class PermanentError extends Error {}

export function backoffMs(attempt: number, baseMs = 30_000, capMs = 6 * 3600_000): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp * (0.8 + Math.random() * 0.4));
}

/**
 * Durable job queue on SQLite. Jobs are claimed with a lease; crashed workers' jobs are
 * reclaimed when the lease expires. Failed jobs retry with exponential backoff and end up in
 * status 'failed' (dead letter) after max_attempts.
 */
export class Queue {
  readonly workerId = `${os.hostname()}:${process.pid}`;
  constructor(private db: Db) {}

  enqueue(kind: string, payload: Record<string, unknown> = {}, opts: EnqueueOptions = {}): number | null {
    const t = now();
    const runAt = opts.runAt ?? t + (opts.delayMs ?? 0);
    const r = this.db.run(
      `INSERT OR IGNORE INTO jobs(kind, payload, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      kind,
      JSON.stringify(payload),
      opts.priority ?? 0,
      runAt,
      opts.maxAttempts ?? 5,
      opts.dedupeKey ?? null,
      t,
      t,
    );
    return r.changes ? r.lastInsertRowid : null;
  }

  claim(capacity: Map<string, number>, leaseMs = 5 * 60_000): Job[] {
    const kinds = [...capacity].filter(([, n]) => n > 0).map(([k]) => k);
    if (!kinds.length) return [];
    const t = now();
    return this.db.tx(() => {
      // Reclaim expired leases.
      this.db.run(
        `UPDATE jobs SET status='pending', locked_by=NULL, locked_until=NULL, updated_at=?
         WHERE status='running' AND locked_until < ?`,
        t,
        t,
      );
      const placeholders = kinds.map(() => "?").join(",");
      const total = [...capacity.values()].reduce((a, b) => a + Math.max(0, b), 0);
      const rows = this.db.all<{
        id: number;
        kind: string;
        payload: string;
        attempts: number;
        max_attempts: number;
        priority: number;
      }>(
        `SELECT id, kind, payload, attempts, max_attempts, priority FROM jobs
         WHERE status='pending' AND run_at <= ? AND kind IN (${placeholders})
         ORDER BY priority DESC, run_at ASC LIMIT ?`,
        t,
        ...kinds,
        total * 3,
      );
      const left = new Map(capacity);
      const claimed: Job[] = [];
      for (const r of rows) {
        const n = left.get(r.kind) ?? 0;
        if (n <= 0) continue;
        left.set(r.kind, n - 1);
        this.db.run(
          `UPDATE jobs SET status='running', locked_by=?, locked_until=?, updated_at=? WHERE id=?`,
          this.workerId,
          t + leaseMs,
          t,
          r.id,
        );
        claimed.push({
          id: r.id,
          kind: r.kind,
          payload: parseJson(r.payload, {}),
          attempts: r.attempts,
          maxAttempts: r.max_attempts,
          priority: r.priority,
        });
      }
      return claimed;
    });
  }

  complete(job: Job): void {
    this.db.run(`DELETE FROM jobs WHERE id=?`, job.id);
    metrics.jobs.inc({ kind: job.kind, outcome: "ok" });
  }

  reschedule(job: Job, delayMs: number): void {
    this.db.run(
      `UPDATE jobs SET status='pending', run_at=?, locked_by=NULL, locked_until=NULL, updated_at=? WHERE id=?`,
      now() + delayMs,
      now(),
      job.id,
    );
    metrics.jobs.inc({ kind: job.kind, outcome: "rescheduled" });
  }

  fail(job: Job, err: unknown, permanent = false): void {
    const attempts = job.attempts + 1;
    const message = err instanceof Error ? err.message : String(err);
    if (permanent || attempts >= job.maxAttempts) {
      this.db.run(
        `UPDATE jobs SET status='failed', attempts=?, last_error=?, locked_by=NULL, locked_until=NULL, updated_at=? WHERE id=?`,
        attempts,
        message.slice(0, 2000),
        now(),
        job.id,
      );
      metrics.jobs.inc({ kind: job.kind, outcome: "dead" });
      log.warn({ job: job.id, kind: job.kind, err: message }, "job moved to dead letter");
    } else {
      this.db.run(
        `UPDATE jobs SET status='pending', attempts=?, last_error=?, run_at=?, locked_by=NULL, locked_until=NULL, updated_at=? WHERE id=?`,
        attempts,
        message.slice(0, 2000),
        now() + backoffMs(attempts),
        now(),
        job.id,
      );
      metrics.jobs.inc({ kind: job.kind, outcome: "retry" });
    }
  }

  depth(): Record<string, number> {
    const rows = this.db.all<{ kind: string; n: number }>(
      `SELECT kind, COUNT(*) n FROM jobs WHERE status IN ('pending','running') GROUP BY kind`,
    );
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
  }

  deadLetters(limit = 50): Array<Record<string, unknown>> {
    return this.db.all(
      `SELECT id, kind, payload, attempts, last_error, updated_at FROM jobs WHERE status='failed' ORDER BY updated_at DESC LIMIT ?`,
      limit,
    );
  }

  retryDead(id: number): boolean {
    return (
      this.db.run(
        `UPDATE jobs SET status='pending', attempts=0, run_at=?, updated_at=? WHERE id=? AND status='failed'`,
        now(),
        now(),
        id,
      ).changes > 0
    );
  }
}
