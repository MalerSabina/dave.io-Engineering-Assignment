import {
  Counter,
  Gauge,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

/**
 * Metrics registry factory (one per process — keeps tests isolated).
 *
 * Design: the api process serves /metrics, but worker activity is visible
 * anyway — queue depths come live from Redis (BullMQ job counts) and finding
 * totals from Postgres on every scrape. No cross-process push needed, no
 * worker changes needed. Per-process counters cover only what the api itself
 * does (HTTP + webhook intake).
 */
export interface Metrics {
  registry: Registry;
  httpRequests: Counter<string>;
  webhookEvents: Counter<string>;
  queueJobs: Gauge<string>;
  findingsOpen: Gauge<string>;
  lastScanComplete: Gauge<string>;
  lastScanResources: Gauge<string>;
  lastScanTimestamp: Gauge<string>;
}

export function createMetrics(): Metrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: 'dave_' });
  const registers = [registry];
  return {
    registry,
    httpRequests: new Counter({
      name: 'dave_http_requests_total',
      help: 'HTTP requests handled by the api, by route and status.',
      labelNames: ['method', 'route', 'status'],
      registers,
    }),
    webhookEvents: new Counter({
      name: 'dave_webhook_events_total',
      help: 'Webhook deliveries by intake outcome.',
      labelNames: ['result'],
      registers,
    }),
    queueJobs: new Gauge({
      name: 'dave_queue_jobs',
      help: 'BullMQ job counts by queue and state (live from Redis).',
      labelNames: ['queue', 'state'],
      registers,
    }),
    findingsOpen: new Gauge({
      name: 'dave_findings_open',
      help: 'Open findings by kind (live from Postgres).',
      labelNames: ['kind'],
      registers,
    }),
    lastScanComplete: new Gauge({
      name: 'dave_last_scan_complete',
      help: 'Whether the most recent finished scan read every partition (1/0).',
      registers,
    }),
    lastScanResources: new Gauge({
      name: 'dave_last_scan_resources',
      help: 'Resources seen by the most recent finished scan.',
      registers,
    }),
    lastScanTimestamp: new Gauge({
      name: 'dave_last_scan_timestamp_seconds',
      help: 'When the most recent finished scan ended (unix time).',
      registers,
    }),
  };
}

/** Narrow source interfaces so the scrape is unit-testable with fakes. */
export interface QueueCounts {
  queue: string;
  counts: Record<string, number>;
}
export interface MetricsSources {
  listQueueCounts(): Promise<QueueCounts[]>;
  listOpenFindings(): Promise<Array<{ kind: string; count: number }>>;
  lastFinishedScan(): Promise<{ complete: boolean; resources: number; finishedAt: Date } | null>;
}

/** Refresh live gauges from shared Redis/Postgres, then render exposition text. */
export async function renderMetrics(m: Metrics, sources: MetricsSources): Promise<string> {
  for (const { queue, counts } of await sources.listQueueCounts()) {
    for (const [state, n] of Object.entries(counts)) {
      m.queueJobs.set({ queue, state }, n);
    }
  }
  for (const { kind, count } of await sources.listOpenFindings()) {
    m.findingsOpen.set({ kind }, count);
  }
  const last = await sources.lastFinishedScan();
  if (last) {
    m.lastScanComplete.set(last.complete ? 1 : 0);
    m.lastScanResources.set(last.resources);
    m.lastScanTimestamp.set(Math.floor(last.finishedAt.getTime() / 1000));
  }
  return m.registry.metrics();
}
