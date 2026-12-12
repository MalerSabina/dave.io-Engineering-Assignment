import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { createMetrics, renderMetrics } from '../src/lib/metrics.js';
import { registerMetricsRoute } from '../src/modules/health/index.js';

describe('metrics', () => {
  it('renders queue depths, open findings, and last scan', async () => {
    const m = createMetrics();
    m.httpRequests.inc({ method: 'GET', route: '/x', status: '200' });
    const body = await renderMetrics(m, {
      listQueueCounts: async () => [
        { queue: 'inventory-events', counts: { waiting: 2, failed: 1 } },
      ],
      listOpenFindings: async () => [{ kind: 'public-s3-bucket', count: 3 }],
      lastFinishedScan: async () => ({
        complete: true,
        resources: 2097,
        finishedAt: new Date('2026-12-12T00:00:00.000Z'),
      }),
    });
    assert.match(body, /dave_queue_jobs\{queue="inventory-events",state="waiting"\} 2/);
    assert.match(body, /dave_findings_open\{kind="public-s3-bucket"\} 3/);
    assert.match(body, /dave_last_scan_complete 1/);
    assert.match(body, /dave_last_scan_resources 2097/);
    assert.match(body, /dave_http_requests_total\{method="GET",route="\/x",status="200"\} 1/);
  });

  it('serves exposition text on /metrics with no finished scan', async () => {
    const app = Fastify();
    const m = createMetrics();
    registerMetricsRoute(app, m, {
      listQueueCounts: async () => [],
      listOpenFindings: async () => [],
      lastFinishedScan: async () => null,
    });
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'] as string, /text\/plain/);
    assert.match(res.body, /dave_http_requests_total/);
    await app.close();
  });
});
