/**
 * Minimal Prometheus metrics registry (counters, gauges, histograms) with no dependencies.
 * Exposed at GET /metrics in text exposition format 0.0.4.
 */
type Labels = Record<string, string | number>;

function key(labels?: Labels): string {
  if (!labels) return "";
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}="${String(labels[k]).replace(/["\\\n]/g, "_")}"`)
    .join(",");
}

abstract class Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly type: string,
  ) {}
  abstract render(): string[];
}

export class Counter extends Metric {
  private values = new Map<string, number>();
  constructor(name: string, help: string) {
    super(name, help, "counter");
  }
  inc(labels?: Labels, by = 1): void {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels?: Labels): number {
    return this.values.get(key(labels)) ?? 0;
  }
  render(): string[] {
    return [...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ""} ${v}`);
  }
}

export class Gauge extends Metric {
  private values = new Map<string, number>();
  private collector?: () => void;
  constructor(name: string, help: string) {
    super(name, help, "gauge");
  }
  set(labels: Labels | undefined, v: number): void {
    this.values.set(key(labels), v);
  }
  onCollect(fn: () => void): void {
    this.collector = fn;
  }
  render(): string[] {
    try {
      this.collector?.();
    } catch {
      /* collection errors must not break /metrics */
    }
    return [...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ""} ${v}`);
  }
}

export class Histogram extends Metric {
  private series = new Map<string, { buckets: number[]; sum: number; count: number }>();
  constructor(
    name: string,
    help: string,
    readonly bounds: number[] = [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
  ) {
    super(name, help, "histogram");
  }
  observe(labels: Labels | undefined, value: number): void {
    const k = key(labels);
    let s = this.series.get(k);
    if (!s) {
      s = { buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
      this.series.set(k, s);
    }
    this.bounds.forEach((b, i) => {
      if (value <= b) s!.buckets[i]++;
    });
    s.sum += value;
    s.count++;
  }
  startTimer(labels?: Labels): () => number {
    const t = process.hrtime.bigint();
    return () => {
      const secs = Number(process.hrtime.bigint() - t) / 1e9;
      this.observe(labels, secs);
      return secs;
    };
  }
  render(): string[] {
    const out: string[] = [];
    for (const [k, s] of this.series) {
      const pre = k ? `${k},` : "";
      this.bounds.forEach((b, i) => out.push(`${this.name}_bucket{${pre}le="${b}"} ${s.buckets[i]}`));
      out.push(`${this.name}_bucket{${pre}le="+Inf"} ${s.count}`);
      out.push(`${this.name}_sum${k ? `{${k}}` : ""} ${s.sum}`);
      out.push(`${this.name}_count${k ? `{${k}}` : ""} ${s.count}`);
    }
    return out;
  }
}

class Registry {
  private metrics: Metric[] = [];
  register<T extends Metric>(m: T): T {
    this.metrics.push(m);
    return m;
  }
  render(): string {
    const lines: string[] = [];
    for (const m of this.metrics) {
      lines.push(`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`, ...m.render());
    }
    return lines.join("\n") + "\n";
  }
}

export const registry = new Registry();

export const metrics = {
  fetches: registry.register(new Counter("rsslistener_fetch_total", "Source fetches by outcome")),
  fetchSeconds: registry.register(new Histogram("rsslistener_fetch_seconds", "Fetch duration")),
  itemsIngested: registry.register(new Counter("rsslistener_items_ingested_total", "Items stored, by source kind")),
  dedup: registry.register(new Counter("rsslistener_dedup_total", "Dedup decisions by kind")),
  stageSeconds: registry.register(new Histogram("rsslistener_pipeline_stage_seconds", "Pipeline stage duration")),
  ingestLatency: registry.register(
    new Histogram("rsslistener_ingest_latency_seconds", "Receipt-to-available latency", [
      0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30,
    ]),
  ),
  ruleMatches: registry.register(new Counter("rsslistener_rule_matches_total", "Rule matches (deduplicated per cluster)")),
  percolatorCandidates: registry.register(
    new Counter("rsslistener_percolator_evaluations_total", "Rules evaluated vs total, by kind=candidate|total"),
  ),
  jobs: registry.register(new Counter("rsslistener_jobs_total", "Jobs processed by kind and outcome")),
  queueDepth: registry.register(new Gauge("rsslistener_job_queue_depth", "Pending jobs by kind")),
  webhooks: registry.register(new Counter("rsslistener_webhook_deliveries_total", "Webhook deliveries by outcome")),
  aiTokens: registry.register(new Counter("rsslistener_ai_tokens_total", "AI tokens by provider and direction")),
  mediaProxy: registry.register(new Counter("rsslistener_media_proxy_total", "Media proxy requests by outcome")),
  http: registry.register(new Histogram("rsslistener_http_request_seconds", "HTTP request duration")),
};
