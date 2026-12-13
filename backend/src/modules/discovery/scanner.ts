import { AccessDeniedError } from '../inventory-client/errors.js';
import type {
  ResourcesPage,
  ScanPartition,
  SimResource,
} from '../inventory-client/types.js';
import type { Logger } from 'pino';

export type PartitionStatus = 'ok' | 'denied' | 'failed';

export interface PartitionOutcome {
  type: string;
  /** Null for global types (stored as '' in Postgres). */
  region: string | null;
  status: PartitionStatus;
  count: number;
  error: string | null;
}

export interface ScanSummary {
  jobId: number;
  startedAt: string;
  complete: boolean;
  outcomes: PartitionOutcome[];
  seen: number;
  deleted: string[];
}

/** Narrow surface the scanner needs from inventory-client (InventoryClient satisfies it). */
export interface PartitionLister {
  listPartitions(): Promise<ScanPartition[]>;
  listAll(
    partition: ScanPartition,
    opts?: { limit?: number; onPage?: (page: ResourcesPage) => void | Promise<void> },
  ): Promise<SimResource[]>;
}

/** Narrow surface the scanner needs from the account model (GraphRepo satisfies it). */
export interface AccountSink {
  upsertResource(resource: SimResource, opts?: { onEqual?: 'refresh' | 'stale' }): Promise<unknown>;
  /** Soft-deletes every live node untouched since the cutoff; returns their ARNs. */
  deleteUnseen(cutoffIso: string): Promise<string[]>;
}

export interface ScanJobStore {
  createJob(startedAt: string): Promise<number>;
  recordPartition(jobId: number, outcome: PartitionOutcome): Promise<void>;
  finalizeJob(jobId: number, complete: boolean): Promise<void>;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (next < items.length) {
        const idx = next;
        next += 1;
        results[idx] = (await fn(items[idx] as T)) as R;
      }
    },
  );
  await Promise.all(workers);
  return results as R[];
}

async function scanOnePartition(
  client: PartitionLister,
  sink: AccountSink,
  partition: ScanPartition,
  pageLimit: number,
  collected: SimResource[],
): Promise<PartitionOutcome> {
  const base = {
    type: partition.type,
    region: partition.region ?? null,
    count: 0,
  };
  try {
    await client.listAll(partition, {
      limit: pageLimit,
      onPage: async (page) => {
        for (const resource of page.resources) {
          await sink.upsertResource(resource, { onEqual: 'refresh' });
          collected.push(resource);
          base.count += 1;
        }
      },
    });
    return { ...base, status: 'ok', error: null };
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      return { ...base, status: 'denied', error: err.message };
    }
    return { ...base, status: 'failed', error: (err as Error).message };
  }
}

export interface ScanOptions {
  client: PartitionLister;
  sink: AccountSink;
  store: ScanJobStore;
  concurrency: number;
  pageLimit?: number;
  log?: Logger;
}

/**
 * Run one full scan: fan out all catalog partitions with bounded concurrency,
 * stream every page into the account model, then reconcile deletions.
 *
 * Deletion rule (README §3): only when EVERY partition succeeded do we treat
 * stored-but-unseen resources (untouched since scan start) as gone. Any
 * denied/failed partition → no deletions, scan marked incomplete.
 */
export async function runScan(deps: ScanOptions): Promise<ScanSummary> {
  const { store, concurrency, pageLimit = 100, log } = deps;
  const startedAt = new Date().toISOString();
  const jobId = await store.createJob(startedAt);
  log?.info({ jobId, startedAt }, 'scan started');

  try {
    return await scanJob({ ...deps, concurrency, pageLimit, startedAt, jobId });
  } catch (err) {
    // Never leave the job unfinished: a crashed scan is recorded as incomplete.
    await store.finalizeJob(jobId, false).catch(() => undefined);
    throw err;
  }
}

async function scanJob(
  deps: ScanOptions & { pageLimit: number; startedAt: string; jobId: number },
): Promise<ScanSummary> {
  const { client, sink, store, concurrency, pageLimit, log, startedAt, jobId } = deps;
  const collected: SimResource[] = [];

  const partitions = await client.listPartitions();
  const outcomes = await mapLimit(partitions, concurrency, async (p) => {
    const outcome = await scanOnePartition(client, sink, p, pageLimit, collected);
    await store.recordPartition(jobId, outcome);
    if (outcome.status === 'ok') {
      log?.info(
        { jobId, partition: `${outcome.type} @ ${outcome.region ?? 'global'}` },
        `partition ok (${outcome.count} resources)`,
      );
    } else {
      log?.warn(
        { jobId, partition: `${outcome.type} @ ${outcome.region ?? 'global'}`, error: outcome.error },
        `partition ${outcome.status} — recorded, continuing`,
      );
    }
    return outcome;
  });

  // Second pass: partitions finish in any order, so a resource may have been
  // upserted before its edge targets existed. Re-upsert everything now (equal
  // version → 'refreshed': attributes untouched, edges rebuilt; if an event
  // bumped the version meanwhile → 'stale': harmless). Runs on partial scans too.
  await mapLimit(collected, concurrency, (r) => sink.upsertResource(r, { onEqual: 'refresh' }));
  log?.info({ jobId, resources: collected.length }, 'edges pass done');

  const seen = outcomes.reduce((n, o) => n + o.count, 0);
  const complete = outcomes.every((o) => o.status === 'ok');
  let deleted: string[] = [];
  if (complete && seen > 0) {
    deleted = await sink.deleteUnseen(startedAt);
    for (const arn of deleted) {
      log?.info(
        { jobId, arn, reason: 'complete scan did not return it and no event touched it since scan start' },
        'resource deleted',
      );
    }
    if (deleted.length > 0) log?.info({ jobId, deleted: deleted.length }, 'scan deletions applied');
  } else {
    log?.warn({ jobId, complete, seen }, 'scan incomplete — no deletions applied');
  }

  await store.finalizeJob(jobId, complete);
  log?.info({ jobId, complete, seen, deleted: deleted.length }, 'scan finished');
  return { jobId, startedAt, complete, outcomes, seen, deleted };
}
