import { AccessDeniedError } from '../inventory-client/errors.js';
import type {
  ResourcesPage,
  ScanPartition,
  SimResource,
} from '../inventory-client/types.js';
import type { UpsertResult } from '../graph/index.js';
import type { Logger } from 'pino';

export type PartitionStatus = 'ok' | 'denied' | 'failed';

export interface PartitionOutcome {
  type: string;
  /** Null for global types (stored as '' in Postgres). */
  region: string | null;
  status: PartitionStatus;
  count: number;
  error: string | null;
  /** Resources force-applied because the sim restarted its history. */
  resets: number;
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
  upsertResource(resource: SimResource): Promise<UpsertResult>;
  listArnsOlderThan(cutoffIso: string): Promise<string[]>;
  getVersions(arns: string[]): Promise<Record<string, number>>;
  deleteMany(arns: string[]): Promise<number>;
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
  tombstones?: ScanOptions['tombstones'],
): Promise<PartitionOutcome> {
  const base = {
    type: partition.type,
    region: partition.region ?? null,
    count: 0,
    resets: 0,
  };
  try {
    await client.listAll(partition, {
      limit: pageLimit,
      onPage: async (page) => {
        for (const resource of page.resources) {
          const result = await sink.upsertResource(resource);
          if (result === 'reset') {
            base.resets += 1;
            await tombstones?.clear(resource.arn);
          }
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
  /** Optional delete markers: scan-deletes record the last stored version so
   * a late out-of-order event cannot resurrect the node; history resets clear
   * stale markers. Backed by the events module's tombstone table; omitted in
   * unit tests via fakes. */
  tombstones?: {
    record(arn: string, version: number): Promise<void>;
    clear(arn: string): Promise<void>;
  };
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
  const { client, sink, store, concurrency, pageLimit = 100, log, tombstones } = deps;
  const startedAt = new Date().toISOString();
  const jobId = await store.createJob(startedAt);
  log?.info({ jobId, startedAt }, 'scan started');

  const partitions = await client.listPartitions();
  const outcomes = await mapLimit(partitions, concurrency, async (p) => {
    const outcome = await scanOnePartition(client, sink, p, pageLimit, tombstones);
    await store.recordPartition(jobId, outcome);
    if (outcome.status === 'ok') {
      log?.info(
        { jobId, partition: `${outcome.type} @ ${outcome.region ?? 'global'}` },
        `partition ok (${outcome.count} resources)`,
      );
      if (outcome.resets > 0) {
        log?.warn(
          { jobId, partition: `${outcome.type} @ ${outcome.region ?? 'global'}`, resets: outcome.resets },
          'history reset detected — sim restarted versions at 1, force-applied',
        );
      }
    } else {
      log?.warn(
        { jobId, partition: `${outcome.type} @ ${outcome.region ?? 'global'}`, error: outcome.error },
        `partition ${outcome.status} — recorded, continuing`,
      );
    }
    return outcome;
  });

  const seen = outcomes.reduce((n, o) => n + o.count, 0);
  const complete = outcomes.every((o) => o.status === 'ok');
  let deleted: string[] = [];
  if (complete && seen > 0) {
    const stale = await sink.listArnsOlderThan(startedAt);
    if (stale.length > 0) {
      if (tombstones) {
        const versions = await sink.getVersions(stale);
        for (const [arn, version] of Object.entries(versions)) {
          await tombstones.record(arn, version);
        }
      }
      await sink.deleteMany(stale);
      deleted = stale;
      for (const arn of stale) {
        log?.info(
          { jobId, arn, reason: 'complete scan did not return it and no event touched it since scan start' },
          'resource deleted',
        );
      }
      log?.info({ jobId, deleted: deleted.length }, 'scan deletions applied');
    }
  } else {
    log?.warn({ jobId, complete, seen }, 'scan incomplete — no deletions applied');
  }

  await store.finalizeJob(jobId, complete);
  log?.info({ jobId, complete, seen, deleted: deleted.length }, 'scan finished');
  return { jobId, startedAt, complete, outcomes, seen, deleted };
}
