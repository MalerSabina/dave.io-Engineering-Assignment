import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AccessDeniedError } from '../src/modules/inventory-client/errors.js';
import type {
  ResourcesPage,
  ScanPartition,
  SimResource,
} from '../src/modules/inventory-client/types.js';
import {
  runScan,
  type AccountSink,
  type PartitionLister,
  type ScanJobStore,
} from '../src/modules/discovery/scanner.js';
import { MemModel } from './helpers/memModel.js';

function res(arn: string, version = 1): SimResource {
  return {
    arn,
    id: arn.split('/').pop() ?? arn,
    type: 's3:bucket',
    region: 'us-east-1',
    accountId: '1',
    tags: {},
    version,
    lastModified: '2025-12-10T00:00:00.000Z',
    attributes: {},
  };
}

class FakeClient implements PartitionLister {
  constructor(
    private readonly partitions: ScanPartition[],
    private readonly behavior: Record<string, { pages?: SimResource[][]; error?: Error }>,
  ) {}

  async listPartitions(): Promise<ScanPartition[]> {
    return this.partitions;
  }

  async listAll(
    partition: ScanPartition,
    opts?: { onPage?: (page: ResourcesPage) => void | Promise<void> },
  ): Promise<SimResource[]> {
    const key = partition.region ? `${partition.type}@${partition.region}` : partition.type;
    const b = this.behavior[key] ?? { pages: [[]] };
    if (b.error) throw b.error;
    const all: SimResource[] = [];
    for (const page of b.pages ?? [[]]) {
      all.push(...page);
      await opts?.onPage?.({ resources: page, nextCursor: null });
    }
    return all;
  }
}

class FakeSink extends MemModel implements AccountSink {}

class MemStore implements ScanJobStore {
  jobs: { id: number; complete: boolean | null }[] = [];
  partitions: { jobId: number; status: string }[] = [];

  async createJob(): Promise<number> {
    this.jobs.push({ id: this.jobs.length + 1, complete: null });
    return this.jobs.length;
  }

  async recordPartition(jobId: number, o: { status: string }): Promise<void> {
    this.partitions.push({ jobId, status: o.status });
  }

  async finalizeJob(jobId: number, complete: boolean): Promise<void> {
    this.jobs[jobId - 1]!.complete = complete;
  }
}

const PARTS: ScanPartition[] = [
  { type: 's3:bucket' },
  { type: 'ec2:volume', region: 'us-east-1' },
  { type: 'ec2:instance', region: 'us-east-1' },
];

describe('runScan', () => {
  let sink: FakeSink;
  let store: MemStore;

  beforeEach(() => {
    sink = new FakeSink();
    store = new MemStore();
  });

  it('denied partition: recorded, rest finishes, no deletions', async () => {
    sink.nodes.set('arn:old', { version: 1, deleted: false, lastSeen: '2000-01-01T00:00:00.000Z' });
    const client = new FakeClient(PARTS, {
      's3:bucket': { pages: [[res('arn:a'), res('arn:b')]] },
      'ec2:volume@us-east-1': { error: new AccessDeniedError('AccessDenied reading x') },
      'ec2:instance@us-east-1': { pages: [[res('arn:c')]] },
    });
    const summary = await runScan({ client, sink, store, concurrency: 2 });
    assert.equal(summary.complete, false);
    assert.equal(summary.seen, 3);
    assert.deepEqual(summary.deleted, []);
    assert.ok(sink.live('arn:old'), 'stale node kept on incomplete scan');
    assert.deepEqual(
      store.partitions.map((p) => p.status).sort(),
      ['denied', 'ok', 'ok'],
    );
    assert.equal(store.jobs[0]?.complete, false);
  });

  it('full success: deletes only resources untouched since scan start', async () => {
    sink.nodes.set('arn:gone', { version: 1, deleted: false, lastSeen: '2000-01-01T00:00:00.000Z' });
    const client = new FakeClient(PARTS, {
      's3:bucket': { pages: [[res('arn:a')]] },
      'ec2:volume@us-east-1': { pages: [[]] },
      'ec2:instance@us-east-1': { pages: [[res('arn:c')]] },
    });
    const summary = await runScan({ client, sink, store, concurrency: 2 });
    assert.equal(summary.complete, true);
    assert.deepEqual(summary.deleted, ['arn:gone']);
    assert.ok(sink.live('arn:a') && sink.live('arn:c'));
    assert.ok(!sink.live('arn:gone'));
    assert.equal(store.jobs[0]?.complete, true);
  });

  it('failed partition: recorded, no deletions', async () => {
    const client = new FakeClient(PARTS, {
      's3:bucket': { pages: [[res('arn:a')]] },
      'ec2:volume@us-east-1': { error: new Error('boom 503') },
      'ec2:instance@us-east-1': { pages: [[]] },
    });
    const summary = await runScan({ client, sink, store, concurrency: 3 });
    assert.equal(summary.complete, false);
    assert.deepEqual(summary.deleted, []);
    assert.deepEqual(
      store.partitions.map((p) => p.status).sort(),
      ['failed', 'ok', 'ok'],
    );
  });

  it('scan delete keeps the version; rescan at that version resurrects it', async () => {
    sink.nodes.set('arn:gone', { version: 4, deleted: false, lastSeen: '2000-01-01T00:00:00.000Z' });
    const empty = new FakeClient(PARTS, {
      's3:bucket': { pages: [[res('arn:a')]] },
      'ec2:volume@us-east-1': { pages: [[]] },
      'ec2:instance@us-east-1': { pages: [[]] },
    });
    const first = await runScan({ client: empty, sink, store, concurrency: 2 });
    assert.deepEqual(first.deleted, ['arn:gone']);
    assert.equal(sink.nodes.get('arn:gone')?.version, 4, 'tombstone keeps version');
    assert.ok(!sink.live('arn:gone'));

    // A later scan that sees it at the same version brings it back (applied).
    const back = new FakeClient([{ type: 's3:bucket' }], { 's3:bucket': { pages: [[res('arn:gone', 4)]] } });
    await runScan({ client: back, sink, store, concurrency: 1 });
    assert.ok(sink.live('arn:gone'));
  });

  it('deleteUnseen skips nodes touched after the cutoff', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    sink.nodes.set('arn:fresh', { version: 2, deleted: false, lastSeen: future });
    sink.nodes.set('arn:old', { version: 2, deleted: false, lastSeen: '2000-01-01T00:00:00.000Z' });
    const gone = await sink.deleteUnseen(new Date().toISOString());
    assert.deepEqual(gone, ['arn:old']);
    assert.ok(sink.live('arn:fresh'));
  });

  it('a live node the scan returned at an OLDER version is still seen (not deleted)', async () => {
    sink.nodes.set('arn:a', { version: 5, deleted: false, lastSeen: '2000-01-01T00:00:00.000Z' });
    const client = new FakeClient([{ type: 's3:bucket' }], { 's3:bucket': { pages: [[res('arn:a', 1)]] } });
    const summary = await runScan({ client, sink, store, concurrency: 1 });
    assert.equal(summary.complete, true);
    assert.deepEqual(summary.deleted, []);
    assert.ok(sink.live('arn:a'));
    assert.equal(sink.nodes.get('arn:a')?.version, 5);
  });

  it('a crashed scan (catalog throws) is finalized as incomplete and rethrown', async () => {
    const client = new FakeClient(PARTS, {});
    client.listPartitions = async () => {
      throw new Error('catalog down');
    };
    await assert.rejects(() => runScan({ client, sink, store, concurrency: 1 }), /catalog down/);
    assert.equal(store.jobs[0]?.complete, false);
  });

  it('second edge pass re-upserts every scanned resource', async () => {
    const client = new FakeClient([{ type: 's3:bucket' }], { 's3:bucket': { pages: [[res('arn:a'), res('arn:b')]] } });
    await runScan({ client, sink, store, concurrency: 2 });
    assert.equal(sink.upserts.filter((r) => r.arn === 'arn:a').length, 2, 'once per pass');
  });
});
