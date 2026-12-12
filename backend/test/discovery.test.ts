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
import type { UpsertResult } from '../src/modules/graph/index.js';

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

class FakeSink implements AccountSink {
  nodes = new Map<string, { version: number; lastSeen: string }>();

  async upsertResource(r: SimResource): Promise<UpsertResult> {
    const cur = this.nodes.get(r.arn);
    if (cur && cur.version > r.version && r.version !== 1) return 'stale';
    const result: UpsertResult =
      !cur || cur.version < r.version ? 'applied' : cur.version === r.version ? 'refreshed' : 'reset';
    this.nodes.set(r.arn, { version: r.version, lastSeen: new Date().toISOString() });
    return result;
  }

  async listArnsOlderThan(cutoff: string): Promise<string[]> {
    return [...this.nodes.entries()].filter(([, n]) => n.lastSeen < cutoff).map(([arn]) => arn);
  }

  async getVersions(arns: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const arn of arns) {
      const v = this.nodes.get(arn)?.version;
      if (v !== undefined) out[arn] = v;
    }
    return out;
  }

  async deleteMany(arns: string[]): Promise<number> {
    let n = 0;
    for (const arn of arns) if (this.nodes.delete(arn)) n += 1;
    return n;
  }
}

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

class FakeTombstones {
  marks = new Map<string, number>();
  async get(arn: string): Promise<number | null> {
    return this.marks.get(arn) ?? null;
  }
  async record(arn: string, version: number): Promise<void> {
    this.marks.set(arn, Math.max(this.marks.get(arn) ?? 0, version));
  }
  async clear(arn: string): Promise<void> {
    this.marks.delete(arn);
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
    sink.nodes.set('arn:old', { version: 1, lastSeen: '2000-01-01T00:00:00.000Z' });
    const client = new FakeClient(PARTS, {
      's3:bucket': { pages: [[res('arn:a'), res('arn:b')]] },
      'ec2:volume@us-east-1': { error: new AccessDeniedError('AccessDenied reading x') },
      'ec2:instance@us-east-1': { pages: [[res('arn:c')]] },
    });
    const summary = await runScan({ client, sink, store, concurrency: 2 });
    assert.equal(summary.complete, false);
    assert.equal(summary.seen, 3);
    assert.deepEqual(summary.deleted, []);
    assert.ok(sink.nodes.has('arn:old'), 'stale node kept on incomplete scan');
    assert.deepEqual(
      store.partitions.map((p) => p.status).sort(),
      ['denied', 'ok', 'ok'],
    );
    assert.equal(store.jobs[0]?.complete, false);
  });

  it('full success: deletes only resources untouched since scan start', async () => {
    sink.nodes.set('arn:gone', { version: 1, lastSeen: '2000-01-01T00:00:00.000Z' });
    const client = new FakeClient(PARTS, {
      's3:bucket': { pages: [[res('arn:a')]] },
      'ec2:volume@us-east-1': { pages: [[]] },
      'ec2:instance@us-east-1': { pages: [[res('arn:c')]] },
    });
    const summary = await runScan({ client, sink, store, concurrency: 2 });
    assert.equal(summary.complete, true);
    assert.deepEqual(summary.deleted, ['arn:gone']);
    assert.ok(sink.nodes.has('arn:a') && sink.nodes.has('arn:c'));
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

  it('scan-deletes record tombstones at last stored version', async () => {
    sink.nodes.set('arn:gone', { version: 4, lastSeen: '2000-01-01T00:00:00.000Z' });
    const tombstones = new FakeTombstones();
    const client = new FakeClient(PARTS, {
      's3:bucket': { pages: [[res('arn:a')]] },
      'ec2:volume@us-east-1': { pages: [[]] },
      'ec2:instance@us-east-1': { pages: [[]] },
    });
    const summary = await runScan({ client, sink, store, concurrency: 2, tombstones });
    assert.equal(summary.complete, true);
    assert.deepEqual(summary.deleted, ['arn:gone']);
    assert.equal(tombstones.marks.get('arn:gone'), 4);
  });

  it('history reset: v1 over newer stored force-applies and clears tombstones', async () => {
    sink.nodes.set('arn:a', { version: 5, lastSeen: '2000-01-01T00:00:00.000Z' });
    const tombstones = new FakeTombstones();
    tombstones.marks.set('arn:a', 5);
    const client = new FakeClient([{ type: 's3:bucket' }], {
      's3:bucket': { pages: [[res('arn:a', 1)]] },
    });
    const summary = await runScan({ client, sink, store, concurrency: 1, tombstones });
    assert.equal(summary.complete, true);
    assert.equal(sink.nodes.get('arn:a')?.version, 1);
    assert.ok(!tombstones.marks.has('arn:a'), 'old-history marker cleared');
    assert.deepEqual(summary.deleted, []);
    assert.equal(summary.outcomes[0]?.resets, 1);
  });
});
