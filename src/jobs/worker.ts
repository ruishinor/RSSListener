import { log } from "../log.js";
import { Job, PermanentError, Queue, Reschedule } from "./queue.js";

export type Handler = (payload: any, job: Job) => Promise<void>;

interface Registration {
  handler: Handler;
  concurrency: number;
  leaseMs: number;
}

/** Polls the durable queue and runs handlers with per-kind concurrency limits. */
export class Worker {
  private regs = new Map<string, Registration>();
  private running = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private stopped = true;
  private inflight = new Set<Promise<void>>();

  constructor(
    private queue: Queue,
    private pollMs = 500,
  ) {}

  register(kind: string, handler: Handler, opts: { concurrency?: number; leaseMs?: number } = {}): void {
    this.regs.set(kind, { handler, concurrency: opts.concurrency ?? 2, leaseMs: opts.leaseMs ?? 5 * 60_000 });
  }

  kinds(): string[] {
    return [...this.regs.keys()];
  }

  start(): void {
    this.stopped = false;
    const loop = () => {
      if (this.stopped) return;
      try {
        this.tick();
      } catch (e) {
        log.error({ err: e }, "worker tick failed");
      }
      this.timer = setTimeout(loop, this.pollMs);
    };
    loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await Promise.allSettled([...this.inflight]);
  }

  /** Claim and start as many jobs as capacity allows. Returns number started. */
  tick(): number {
    const cap = new Map<string, number>();
    for (const [kind, reg] of this.regs) cap.set(kind, reg.concurrency - (this.running.get(kind) ?? 0));
    const maxLease = Math.max(...[...this.regs.values()].map((r) => r.leaseMs), 60_000);
    const jobs = this.queue.claim(cap, maxLease);
    for (const job of jobs) {
      const p = this.run(job).finally(() => this.inflight.delete(p));
      this.inflight.add(p);
    }
    return jobs.length;
  }

  /** Run until the queue has no due jobs (used by tests and CLI one-shots). */
  async drain(maxRounds = 100): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      const started = this.tick();
      if (started === 0 && this.inflight.size === 0) return;
      await Promise.race([...this.inflight, new Promise((r) => setTimeout(r, 5))]);
      if (this.inflight.size) await Promise.allSettled([...this.inflight]);
    }
  }

  private async run(job: Job): Promise<void> {
    const reg = this.regs.get(job.kind);
    if (!reg) return;
    this.running.set(job.kind, (this.running.get(job.kind) ?? 0) + 1);
    try {
      await reg.handler(job.payload, job);
      this.queue.complete(job);
    } catch (e) {
      if (e instanceof Reschedule) this.queue.reschedule(job, e.delayMs);
      else {
        log.debug({ job: job.id, kind: job.kind, err: (e as Error).message }, "job failed");
        this.queue.fail(job, e, e instanceof PermanentError);
      }
    } finally {
      this.running.set(job.kind, (this.running.get(job.kind) ?? 1) - 1);
    }
  }
}
