import type { FastifyInstance } from "fastify";
import { type Config, loadConfig } from "./config.js";
import { Db } from "./db/db.js";
import { Queue } from "./jobs/queue.js";
import { Worker } from "./jobs/worker.js";
import { Users } from "./users.js";
import { RuleEngine } from "./rules/engine.js";
import { Pipeline } from "./pipeline/pipeline.js";
import { Sources } from "./sources.js";
import { Items } from "./items.js";
import { HostLimiter, type FetchOptions } from "./ingest/fetch.js";
import { WebSub } from "./ingest/websub.js";
import { MediaProxy } from "./proxy/media.js";
import { Mailer } from "./delivery/mailer.js";
import { Webhooks } from "./delivery/webhooks.js";
import { Digests } from "./delivery/digests.js";
import { Outputs } from "./delivery/outputs.js";
import { InboundEmail } from "./ingest/email.js";
import { Uploads } from "./ingest/uploads.js";
import { Ai } from "./ai/ai.js";
import { WebPush } from "./delivery/webpush.js";
import { Compliance } from "./compliance/compliance.js";
import { closeBrowser } from "./ingest/browser.js";
import { log } from "./log.js";
import { metrics } from "./metrics.js";

/** Service container and process lifecycle. */
export class App {
  readonly cfg: Config;
  readonly db: Db;
  readonly queue: Queue;
  readonly worker: Worker;
  readonly users: Users;
  readonly rules: RuleEngine;
  readonly pipeline: Pipeline;
  readonly sources: Sources;
  readonly items: Items;
  readonly limiter: HostLimiter;
  readonly websub: WebSub;
  readonly proxy: MediaProxy;
  readonly mailer: Mailer;
  readonly webhooks: Webhooks;
  readonly digests: Digests;
  readonly outputs: Outputs;
  readonly email: InboundEmail;
  readonly uploads: Uploads;
  readonly ai: Ai;
  readonly compliance: Compliance;
  readonly push: WebPush;
  http?: FastifyInstance;
  private timers: NodeJS.Timeout[] = [];

  constructor(cfg: Config = loadConfig()) {
    this.cfg = cfg;
    this.db = new Db(cfg.dbPath);
    this.queue = new Queue(this.db);
    this.worker = new Worker(this.queue, cfg.workers.pollMs);
    this.users = new Users(this.db);
    this.rules = new RuleEngine(this.db);
    this.pipeline = new Pipeline(this.db, this.rules, this.queue);
    this.limiter = new HostLimiter(cfg.fetch.perHostConcurrency);
    this.sources = new Sources(this);
    this.items = new Items(this);
    this.websub = new WebSub(this);
    this.proxy = new MediaProxy(this);
    this.mailer = new Mailer(this);
    this.webhooks = new Webhooks(this);
    this.digests = new Digests(this);
    this.outputs = new Outputs(this);
    this.email = new InboundEmail(this);
    this.uploads = new Uploads(this);
    this.ai = new Ai(this);
    this.compliance = new Compliance(this);
    this.push = new WebPush(this);

    this.rules.setSideEffectHandler((action, rule, itemId, userId) => {
      switch (action.type) {
        case "webhook":
          this.webhooks.emit(userId, "rule.matched", { rule: { id: rule.id, name: rule.name, kind: rule.kind }, item: this.webhooks.itemPayload(itemId) }, action.webhookId);
          break;
        case "email":
          this.queue.enqueue("email.alert", { userId, itemId, ruleId: rule.id }, { dedupeKey: `alert:${rule.id}:${itemId}` });
          break;
        case "push":
          this.queue.enqueue("push", { userId, itemId, ruleId: rule.id }, { dedupeKey: `push:${rule.id}:${itemId}`, maxAttempts: 5 });
          break;
        case "fulltext":
          this.queue.enqueue("fulltext", { itemId }, { dedupeKey: `fulltext:${itemId}` });
          break;
        case "summarize":
          this.queue.enqueue("ai", { task: "summary", itemId, userId }, { dedupeKey: `ai:summary:${itemId}:${userId}` });
          break;
        case "translate":
          this.queue.enqueue("ai", { task: `translate:${action.lang}`, itemId, userId }, { dedupeKey: `ai:tr:${action.lang}:${itemId}:${userId}` });
          break;
      }
    });
    this.registerJobs();
    metrics.queueDepth.onCollect(() => {
      for (const [k, v] of Object.entries(this.queue.depth())) metrics.queueDepth.set({ kind: k }, v);
    });
  }

  fetchOptions(): FetchOptions {
    return {
      userAgent: this.cfg.fetch.userAgent,
      allowPrivate: this.cfg.fetch.allowPrivateNetworks,
      timeoutMs: this.cfg.fetch.timeoutMs,
      maxBytes: this.cfg.fetch.maxBytes,
    };
  }

  private registerJobs(): void {
    const w = this.worker;
    const c = this.cfg.workers.concurrency;
    w.register("fetch", (p) => this.sources.fetch(p.sourceId), { concurrency: c, leaseMs: 3 * 60_000 });
    w.register("fulltext", async (p) => void (await this.sources.fullText(p.itemId)), { concurrency: Math.max(1, c >> 1) });
    w.register("websub", (p) => this.websub.request(p.sourceId, p.mode), { concurrency: 2 });
    w.register("webhook", (p) => this.webhooks.deliver(p.deliveryId), { concurrency: 4 });
    w.register("push", (p) => this.push.ruleAlert(p.userId, p.itemId, p.ruleId), { concurrency: 4 });
    w.register("email.alert", (p) => this.mailer.ruleAlert(p.userId, p.itemId, p.ruleId), { concurrency: 2 });
    w.register("ai", (p) => this.ai.runJob(p), { concurrency: 2, leaseMs: 10 * 60_000 });
    w.register("digest", (p) => this.digests.send(p.digestId), { concurrency: 2, leaseMs: 10 * 60_000 });
    w.register("maintenance", (p) => this.compliance.maintenance(p.task), { concurrency: 1, leaseMs: 30 * 60_000 });
  }

  /** One scheduler pass (also used by tests). */
  schedulerTick(): void {
    this.sources.scheduleDue();
    this.websub.renewDue();
    this.digests.scheduleDue();
  }

  async start(): Promise<void> {
    const roles = this.cfg.roles;
    if (roles.has("worker")) this.worker.start();
    if (roles.has("scheduler")) {
      const tick = () => {
        try {
          this.schedulerTick();
        } catch (e) {
          log.error({ err: e }, "scheduler tick failed");
        }
      };
      tick();
      this.timers.push(setInterval(tick, this.cfg.scheduler.tickMs));
      const hourly = () => {
        for (const task of ["retention", "evict-media", "uploads"]) this.queue.enqueue("maintenance", { task }, { dedupeKey: `maint:${task}` });
      };
      this.timers.push(setInterval(hourly, 3600_000));
      setTimeout(hourly, 60_000).unref();
    }
    if (roles.has("smtp") && this.cfg.email.smtpInboundPort > 0) await this.email.startSmtp();
    if (roles.has("api")) {
      const { buildServer } = await import("./api/server.js");
      this.http = await buildServer(this);
      await this.http.listen({ host: this.cfg.host, port: this.cfg.port });
      log.info({ url: this.cfg.publicUrl, roles: [...roles] }, "RSSListener is running");
    }
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    await this.http?.close();
    await this.email.stopSmtp();
    await this.worker.stop();
    await closeBrowser();
    this.db.close();
  }
}
