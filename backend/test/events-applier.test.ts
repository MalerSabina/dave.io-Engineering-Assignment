import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, type EventFetcher, type EventInbox, type EventSink } from '../src/modules/events/applier.js';
import type { UpsertResult } from '../src/modules/graph/index.js';
import type { SimResource } from '../src/modules/inventory-client/index.js';
import type { WebhookEvent } from '../src/modules/events/types.js';

function res(arn: string, version: number): SimResource {
  return {
    arn, id: arn, type: 's3:bucket', region: 'global', accountId: '1',
    tags: {}, version, lastModified: '2026-12-11T00:00:00.000Z', attributes: {},
  };
}

function evt(partial: Partial<WebhookEvent> & { type: WebhookEvent['type'] }): WebhookEvent {
  return {
    eventId: `evt_${Math.random().toString(36).slice(2)}`,
    occurredAt: '2026-12-11T00:00:00.000Z',
    arn: 'arn:x',
    resourceType: 's3:bucket',
    region: 'global',
    accountId: '1',
    version: 1,
    ...partial,
  } as WebhookEvent;
}

class FakeSink implements EventSink {
  versions = new Map<string, number>();
  upserts: SimResource[] = [];
  deletes: string[] = [];

  async getVersion(arn: string): Promise<number | null> {
    return this.versions.get(arn) ?? null;
  }
  async upsertResource(r: SimResource): Promise<UpsertResult> {
    const cur = this.versions.get(r.arn);
    const result: UpsertResult =
      cur === undefined || cur < r.version ? 'applied' : cur === r.version ? 'refreshed' : 'reset';
    this.versions.set(r.arn, r.version);
    this.upserts.push(r);
    return result;
  }
  async deleteResource(arn: string): Promise<boolean> {
    this.deletes.push(arn);
    return this.versions.delete(arn);
  }
}

class FakeFetcher implements EventFetcher {
  constructor(private readonly byArn: Map<string, SimResource | null> = new Map()) {}
  async getResource(arn: string): Promise<SimResource | null> {
    return this.byArn.get(arn) ?? null;
  }
}

class FakeInbox implements EventInbox {
  seen = new Set<string>();
  async claim(eventId: string): Promise<boolean> {
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    return true;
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

describe('applyEvent', () => {
  let sink: FakeSink;
  let inbox: FakeInbox;
  let tombstones: FakeTombstones;

  beforeEach(() => {
    sink = new FakeSink();
    inbox = new FakeInbox();
    tombstones = new FakeTombstones();
  });

  it('inline create applies; redelivery is duplicate', async () => {
    const event = evt({ type: 'resource.created', eventId: 'e1', arn: 'arn:a', version: 1, resource: res('arn:a', 1) } as never);
    const fetcher = new FakeFetcher();
    assert.equal(await applyEvent({ sink, fetcher, inbox, tombstones }, event), 'applied');
    assert.equal(await applyEvent({ sink, fetcher, inbox, tombstones }, event), 'duplicate');
    assert.equal(sink.upserts.length, 1);
  });

  it('out-of-order older update is stale', async () => {
    sink.versions.set('arn:a', 5);
    const fetcher = new FakeFetcher();
    const event = evt({ type: 'resource.updated', arn: 'arn:a', version: 3, resource: res('arn:a', 3) } as never);
    assert.equal(await applyEvent({ sink, fetcher, inbox, tombstones }, event), 'stale');
    assert.equal(sink.upserts.length, 0);
  });

  it('delete removes; older delete after newer state is stale', async () => {
    const fetcher = new FakeFetcher();
    assert.equal(await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.deleted', arn: 'arn:a', version: 2 })), 'deleted');
    assert.deepEqual(sink.deletes, ['arn:a']);

    sink.versions.set('arn:b', 9);
    assert.equal(await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.deleted', arn: 'arn:b', version: 4 })), 'stale');
    assert.ok(!sink.deletes.includes('arn:b'));
  });

  it('hint-only event refetches; 404 deletes', async () => {
    const current = res('arn:role', 7);
    const fetcher = new FakeFetcher(new Map([['arn:role', current]]));
    assert.equal(
      await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'iam.policy.attached', arn: 'arn:role', version: 7, policyArn: 'arn:p' })),
      'applied',
    );

    const missing = new FakeFetcher(new Map([['arn:ghost', null]]));
    assert.equal(
      await applyEvent({ sink, inbox, tombstones, fetcher: missing }, evt({ type: 's3.bucket.policy.changed', arn: 'arn:ghost', version: 4 })),
      'deleted',
    );
    assert.deepEqual(sink.deletes, ['arn:ghost']);
  });

  it('late update after delete is stale (no resurrection)', async () => {
    const fetcher = new FakeFetcher();
    assert.equal(
      await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.created', eventId: 'e1', arn: 'arn:a', version: 1, resource: res('arn:a', 1) } as never)),
      'applied',
    );
    assert.equal(
      await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.deleted', eventId: 'e2', arn: 'arn:a', version: 2 })),
      'deleted',
    );
    assert.equal(tombstones.marks.get('arn:a'), 2);
    // Out-of-order v1 arrives after the v2 delete: must not resurrect.
    assert.equal(
      await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.updated', eventId: 'e3', arn: 'arn:a', version: 1, resource: res('arn:a', 1) } as never)),
      'stale',
    );
    assert.equal(sink.upserts.length, 1);
    // But a genuinely newer v3 still applies.
    assert.equal(
      await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.updated', eventId: 'e4', arn: 'arn:a', version: 3, resource: res('arn:a', 3) } as never)),
      'applied',
    );
    assert.equal(sink.upserts.length, 2);
  });

  it('tombstone keeps the highest delete version', async () => {
    const fetcher = new FakeFetcher();
    await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.deleted', eventId: 'e1', arn: 'arn:a', version: 5 }));
    await applyEvent({ sink, fetcher, inbox, tombstones }, evt({ type: 'resource.deleted', eventId: 'e2', arn: 'arn:a', version: 3 }));
    assert.equal(tombstones.marks.get('arn:a'), 5);
  });

  it('history reset: v1 over newer stored force-applies and clears tombstone', async () => {
    sink.versions.set('arn:a', 5);
    tombstones.marks.set('arn:a', 5);
    const fetcher = new FakeFetcher();
    const result = await applyEvent(
      { sink, fetcher, inbox, tombstones },
      evt({ type: 'resource.updated', eventId: 'e1', arn: 'arn:a', version: 1, resource: res('arn:a', 1) } as never),
    );
    assert.equal(result, 'reset');
    assert.equal(sink.versions.get('arn:a'), 1);
    assert.ok(!tombstones.marks.has('arn:a'));
  });

  it('history reset: v1 delete over newer stored deletes and re-marks', async () => {
    sink.versions.set('arn:a', 5);
    tombstones.marks.set('arn:a', 5);
    const fetcher = new FakeFetcher();
    const result = await applyEvent(
      { sink, fetcher, inbox, tombstones },
      evt({ type: 'resource.deleted', eventId: 'e1', arn: 'arn:a', version: 1 }),
    );
    assert.equal(result, 'deleted');
    assert.equal(tombstones.marks.get('arn:a'), 1);
  });
});
