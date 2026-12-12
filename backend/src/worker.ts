import { Pool } from 'pg';
import { loadEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { eventWorker } from './lib/queue.js';
import { InventoryClient } from './modules/inventory-client/index.js';
import { GraphRepo } from './modules/graph/index.js';
import { PgScanJobStore, migrate } from './modules/discovery/db.js';
import { runScan } from './modules/discovery/scanner.js';
import { startScheduler } from './modules/discovery/scheduler.js';
import { applyEvent } from './modules/events/applier.js';
import { PgEventInbox, PgTombstones, migrateEvents } from './modules/events/store.js';
import {
  DETECTORS,
  findingQueue,
  findingWorker,
  migrateFindings,
  PgFindingStore,
  recomputeFindings,
  type FindingEvent,
} from './modules/findings/index.js';

const env = loadEnv();
const log = createLogger('worker');

/**
 * Worker process: scan jobs + event applier (findings recompute next).
 * Connected to the receiver by the queue; runs as a separate process.
 */
async function main(): Promise<void> {
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  const graph = GraphRepo.fromEnv(env);
  try {
    await migrate(pool);
    await migrateEvents(pool);
    await migrateFindings(pool);
    await graph.ensureSchema();
    const client = new InventoryClient(env.INVENTORY_API_URL);
    const store = new PgScanJobStore(pool);

    const findingEvents = findingQueue(env.REDIS_URL);
    const findingStore = new PgFindingStore(pool);
    const publish = (e: FindingEvent) => {
      findingEvents.add(e.kind, e, { removeOnComplete: 1000 }).catch((err: unknown) => {
        log.error({ err, kind: e.kind, arn: e.finding.arn }, 'failed to publish finding event');
      });
    };
    const recompute = () =>
      recomputeFindings({ detectors: DETECTORS, graph, store: findingStore, publish, log });

    const doScan = async () => {
      const summary = await runScan({
        client,
        sink: graph,
        store,
        concurrency: env.SCAN_CONCURRENCY,
        log,
      });
      await recompute();
      return summary;
    };
    const summary = await doScan();
    log.info(
      { jobId: summary.jobId, complete: summary.complete, seen: summary.seen },
      'boot scan finished',
    );
    startScheduler(env.SCAN_INTERVAL_MINUTES * 60_000, doScan, log);

    const inbox = new PgEventInbox(pool);
    const tombstones = new PgTombstones(pool);
    eventWorker(env.REDIS_URL, async (job) => {
      const result = await applyEvent({ sink: graph, fetcher: client, inbox, tombstones }, job.data);
      const ev = { eventId: job.data.eventId, type: job.data.type, arn: job.data.arn, version: job.data.version, result };
      if (result === 'duplicate') log.info(ev, 'event ignored: duplicate delivery');
      else if (result === 'stale') log.info(ev, 'event ignored: older than stored version');
      else log.info(ev, `event ${result}`);
      if (result === 'deleted') {
        log.info(
          {
            arn: job.data.arn,
            reason:
              job.data.type === 'resource.deleted'
                ? 'resource.deleted event'
                : 'refetch after hint event returned 404',
            eventId: job.data.eventId,
          },
          'resource deleted',
        );
      }
      if (result === 'applied' || result === 'refreshed' || result === 'deleted' || result === 'reset') {
        await recompute();
      }
      return result;
    });
    // Queue consumer that just logs — reviewers read these logs.
    findingWorker(env.REDIS_URL, async (job) => {
      log.info(
        { kind: job.data.kind, findingKind: job.data.finding.kind, arn: job.data.finding.arn },
        job.data.kind === 'finding.opened' ? 'finding opened' : 'finding resolved',
      );
    });
    log.info(
      { intervalMinutes: env.SCAN_INTERVAL_MINUTES },
      'worker running — rescans scheduled, event worker listening',
    );
  } catch (err) {
    await graph.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    throw err;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    log.error({ err }, 'worker failed');
    process.exit(1);
  });
}
