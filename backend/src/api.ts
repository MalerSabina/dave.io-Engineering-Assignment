import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { createPool } from './lib/db.js';
import { registerErrorHandling } from './common/filters.js';
import { registerRequestLogging } from './common/interceptors.js';
import { loadEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { createMetrics } from './lib/metrics.js';
import { eventQueue } from './lib/queue.js';
import { findingQueue } from './modules/findings/index.js';
import { GraphRepo } from './modules/graph/index.js';
import { registerHealthRoutes, registerMetricsRoute } from './modules/health/index.js';
import { parseWebhookEvent, type WebhookEvent } from './modules/events/types.js';
import { verifyWebhookSignature } from './modules/events/verify.js';

const env = loadEnv();
const log = createLogger('api');

/**
 * Receiver process: verifies webhook HMAC on raw bytes, answers 2xx fast,
 * enqueues for the worker. No DB/graph work happens here — the sim retries
 * after 1,2,4,8,16s then drops, so slow handlers lose events.
 */
export function buildApi() {
  const app = Fastify({ logger: false });
  const metrics = createMetrics();

  registerErrorHandling(app);
  registerRequestLogging(app, log, metrics.httpRequests);

  // Keep the RAW string: HMAC is computed over exact bytes, and re-serializing
  // parsed JSON (whitespace/key order) would break the signature.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    done(null, body as string);
  });

  const pool = createPool(env.DATABASE_URL, log);
  const graph = GraphRepo.fromEnv(env);
  const queue = eventQueue(env.REDIS_URL);
  const findingsQueue = findingQueue(env.REDIS_URL);

  registerMetricsRoute(app, metrics, {
    listQueueCounts: async () => {
      const states = ['waiting', 'active', 'completed', 'failed', 'delayed'] as const;
      const [events, findings] = await Promise.all([
        queue.getJobCounts(...states),
        findingsQueue.getJobCounts(...states),
      ]);
      return [
        { queue: 'inventory-events', counts: { ...events } },
        { queue: 'finding-events', counts: { ...findings } },
      ];
    },
    listOpenFindings: async () => {
      const res = await pool.query<{ kind: string; count: string }>(
        "SELECT kind, count(*) AS count FROM findings WHERE status = 'open' GROUP BY kind",
      );
      return res.rows.map((r) => ({ kind: r.kind, count: Number(r.count) }));
    },
    lastFinishedScan: async () => {
      const res = await pool.query<{
        complete: boolean | null;
        resources: string;
        finished_at: Date;
      }>(
        `SELECT j.complete, COALESCE(SUM(p.resource_count), 0) AS resources, j.finished_at
         FROM scan_jobs j LEFT JOIN scan_partitions p ON p.job_id = j.id
         WHERE j.finished_at IS NOT NULL
         GROUP BY j.id ORDER BY j.finished_at DESC LIMIT 1`,
      );
      const row = res.rows[0];
      return row
        ? { complete: row.complete ?? false, resources: Number(row.resources), finishedAt: row.finished_at }
        : null;
    },
  });

  registerHealthRoutes(app, [
    {
      name: 'postgres',
      check: async () => {
        await pool.query('SELECT 1');
      },
    },
    { name: 'neo4j', check: () => graph.ping() },
    {
      name: 'redis',
      check: async () => {
        await queue.waitUntilReady();
      },
    },
    {
      name: 'sim',
      check: async () => {
        const res = await fetch(`${env.INVENTORY_API_URL}/v1/catalog`);
        if (!res.ok) throw new Error(`sim catalog → HTTP ${res.status}`);
      },
    },
  ]);

  app.post('/webhooks/inventory', async (req, reply) => {
    const raw = req.body as string;
    const eventId = req.headers['x-sim-event-id'] as string | undefined;
    const timestamp = req.headers['x-sim-timestamp'] as string | undefined;
    const signature = req.headers['x-sim-signature'] as string | undefined;

    if (!verifyWebhookSignature(env.SIM_WEBHOOK_SECRET, timestamp, raw ?? '', signature)) {
      log.warn({ eventId }, 'webhook rejected: bad signature');
      metrics.webhookEvents.inc({ result: 'bad_signature' });
      return reply.code(401).send({ error: 'bad signature' });
    }

    let event: WebhookEvent;
    try {
      event = parseWebhookEvent(JSON.parse(raw));
    } catch (err) {
      log.warn({ eventId, err }, 'webhook rejected: malformed event');
      metrics.webhookEvents.inc({ result: 'malformed' });
      return reply.code(400).send({ error: 'malformed event' });
    }
    if (eventId !== undefined && eventId !== event.eventId) {
      log.warn({ header: eventId, body: event.eventId }, 'event-id header/body mismatch');
    }

    // jobId = eventId: BullMQ drops re-queues of the same in-flight job.
    // Inbox claim in the worker is the second, durable dedup layer.
    await queue.add('event', event, {
      jobId: event.eventId,
      attempts: 10,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 1000,
    });
    log.info({ eventId: event.eventId, type: event.type, arn: event.arn }, 'webhook enqueued');
    metrics.webhookEvents.inc({ result: 'accepted' });
    return reply.code(202).send({ ok: true });
  });

  app.addHook('onClose', async () => {
    await queue.close().catch(() => undefined);
    await findingsQueue.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await graph.close().catch(() => undefined);
  });

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = buildApi();
  app.listen({ port: env.BACKEND_PORT, host: '0.0.0.0' }, (err) => {
    if (err) {
      log.error({ err }, 'api failed to start');
      process.exit(1);
    }
    log.info({ port: env.BACKEND_PORT }, 'api listening');
  });
}
