import { pathToFileURL } from 'node:url';
import { loadEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { eventWorker } from './lib/queue.js';
import { createPool } from './lib/db.js';
import { owedSingleFlight } from './lib/owedSingleFlight.js';
import { singleFlight } from './lib/singleFlight.js';
import { InventoryClient } from './modules/inventory-client/index.js';
import { GraphRepo } from './modules/graph/index.js';
import { PgScanJobStore, migrate } from './modules/discovery/db.js';
import { runScan } from './modules/discovery/scanner.js';
import { startScheduler } from './modules/discovery/scheduler.js';
import { applyEvent } from './modules/events/applier.js';
import { PgEventInbox, migrateEvents } from './modules/events/store.js';
import {
  DETECTORS,
  findingQueue,
  findingWorker,
  migrateFindings,
  PgFindingStore,
  recomputeFindings,
  relayOutbox,
} from './modules/findings/index.js';

const env = loadEnv();
const log = createLogger('worker');

/**
 * Worker process: scan jobs + event applier (findings recompute next).
 * Connected to the receiver by the queue; runs as a separate process.
 */
async function main(): Promise<void> {
  const pool = createPool(env.DATABASE_URL, log);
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

    // Finding events are committed to a Postgres outbox with the state change,
    // then relayed to the queue (at-least-once; jobId dedups resends).
    const relay = singleFlight(
      () => relayOutbox(pool, findingEvents, log),
      (err) => log.error({ err }, 'finding outbox relay crashed'),
    );
    // Recomputes are single-flight: concurrent triggers coalesce into one rerun.
    // A failed run is remembered as owed and retried by the interval below (the
    // full recompute, never a replay of stale results).
    const recomputer = owedSingleFlight(
      () => recomputeFindings({ detectors: DETECTORS, graph, store: findingStore, log }),
      (err) => log.error({ err }, 'findings recompute failed'),
    );
    const recompute = async (): Promise<void> => {
      await recomputer.run();
      await relay();
    };
    // Relay every tick; an owed recompute is only kicked off, never awaited, so a
    // hung snapshot() cannot stall the outbox relay.
    setInterval(() => {
      if (recomputer.isOwed()) void recompute();
      void relay();
    }, 5_000).unref();
    await relay(); // drain rows left by a crash before anything else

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
    eventWorker(env.REDIS_URL, async (job) => {
      const result = await applyEvent({ sink: graph, fetcher: client, inbox }, job.data);
      const ev = { eventId: job.data.eventId, type: job.data.type, arn: job.data.arn, version: job.data.version, result };
      if (result === 'duplicate') log.info(ev, 'event ignored: duplicate delivery');
      else if (result === 'stale') log.info(ev, 'event ignored: stale (version not newer than stored)');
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
      // A retried job (attemptsMade > 0) may have written the graph and then thrown
      // before markProcessed, so the retry reports 'duplicate'/'stale': recompute
      // anyway (idempotent). Recompute failures are covered by the owed flag.
      if (
        result === 'applied' ||
        result === 'refreshed' ||
        result === 'deleted' ||
        job.attemptsMade > 0
      ) {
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    log.error({ err }, 'worker failed');
    process.exit(1);
  });
}
