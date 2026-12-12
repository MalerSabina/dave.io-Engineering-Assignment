import type { FastifyInstance } from 'fastify';
import { renderMetrics, type Metrics, type MetricsSources } from '../../lib/metrics.js';

export interface DependencyCheck {
  name: string;
  check: () => Promise<void>;
}

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`health check timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Liveness + readiness. `/healthz` is cheap (process alive); `/readyz` probes
 * each dependency with a timeout and reports per-dep status — 503 while any
 * dep is down so orchestration stops routing traffic.
 */
export function registerHealthRoutes(
  app: FastifyInstance,
  checks: DependencyCheck[],
  timeoutMs = 3000,
): void {
  app.get('/healthz', async () => ({ ok: true }));

  app.get('/readyz', async (_req, reply) => {
    const deps: Record<string, 'up' | 'down'> = {};
    await Promise.all(
      checks.map(async (c) => {
        try {
          await withTimeout(c.check(), timeoutMs);
          deps[c.name] = 'up';
        } catch {
          deps[c.name] = 'down';
        }
      }),
    );
    const ok = Object.values(deps).every((v) => v === 'up');
    return reply.code(ok ? 200 : 503).send({ ok, deps });
  });
}

/**
 * Prometheus exposition. Gauges are refreshed from shared Redis/Postgres on
 * every scrape, so worker activity (queue depths, findings, scans) shows up
 * here with no worker-side instrumentation. Scrape optionally — nothing
 * breaks when nobody scrapes.
 */
export function registerMetricsRoute(
  app: FastifyInstance,
  metrics: Metrics,
  sources: MetricsSources,
): void {
  app.get('/metrics', async (_req, reply) => {
    const body = await renderMetrics(metrics, sources);
    return reply.header('content-type', 'text/plain; version=0.0.4').send(body);
  });
}
