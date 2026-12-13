import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, type EventFetcher, type EventInbox } from '../src/modules/events/applier.js';
import type { SimResource } from '../src/modules/inventory-client/index.js';
import type { WebhookEvent } from '../src/modules/events/types.js';
import { MemModel } from './helpers/memModel.js';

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

const upd = (arn: string, version: number, eventId = `e_${arn}_${version}`) =>
  evt({ type: 'resource.updated', eventId, arn, version, resource: res(arn, version) } as never);
const del = (arn: string, version: number, eventId = `d_${arn}_${version}`) =>
  evt({ type: 'resource.deleted', eventId, arn, version });

class FakeFetcher implements EventFetcher {
  failTimes = 0;
  constructor(private readonly byArn: Map<string, SimResource | null> = new Map()) {}
  async getResource(arn: string): Promise<SimResource | null> {
    if (this.failTimes > 0) {
      this.failTimes -= 1;
      throw new Error('sim 503');
    }
    return this.byArn.get(arn) ?? null;
  }
}

class FakeInbox implements EventInbox {
  seen = new Set<string>();
  async isProcessed(id: string): Promise<boolean> {
    return this.seen.has(id);
  }
  async markProcessed(id: string): Promise<void> {
    this.seen.add(id);
  }
}

describe('applyEvent', () => {
  let sink: MemModel;
  let inbox: FakeInbox;
  let fetcher: FakeFetcher;
  const apply = (e: WebhookEvent) => applyEvent({ sink, fetcher, inbox }, e);

  beforeEach(() => {
    sink = new MemModel();
    inbox = new FakeInbox();
    fetcher = new FakeFetcher();
  });

  it('inline create applies; redelivery is duplicate', async () => {
    const e = evt({ type: 'resource.created', eventId: 'e1', arn: 'arn:a', version: 1, resource: res('arn:a', 1) } as never);
    assert.equal(await apply(e), 'applied');
    assert.equal(await apply(e), 'duplicate');
    assert.equal(sink.upserts.length, 1);
  });

  it('same version from a fresh event id is stale (events never refresh)', async () => {
    assert.equal(await apply(upd('arn:a', 2, 'x1')), 'applied');
    assert.equal(await apply(upd('arn:a', 2, 'x2')), 'stale');
  });

  it('out-of-order older update is stale', async () => {
    await apply(upd('arn:a', 5));
    assert.equal(await apply(upd('arn:a', 3)), 'stale');
    assert.equal(sink.upserts.length, 1);
  });

  it('delete removes; older delete after newer state is stale', async () => {
    assert.equal(await apply(del('arn:a', 2)), 'deleted');
    assert.deepEqual(sink.deletes, ['arn:a']);

    await apply(upd('arn:b', 9));
    assert.equal(await apply(del('arn:b', 4)), 'stale');
    assert.ok(sink.live('arn:b'));
  });

  it('hint-only event refetches; 404 deletes', async () => {
    fetcher = new FakeFetcher(new Map([['arn:role', res('arn:role', 7)]]));
    assert.equal(await apply(evt({ type: 'iam.policy.attached', arn: 'arn:role', version: 7, policyArn: 'arn:p' })), 'applied');

    fetcher = new FakeFetcher(new Map([['arn:ghost', null]]));
    assert.equal(await apply(evt({ type: 's3.bucket.policy.changed', arn: 'arn:ghost', version: 4 })), 'deleted');
    assert.deepEqual(sink.deletes, ['arn:ghost']);
  });

  it('late update after delete is stale; a newer version applies', async () => {
    assert.equal(await apply(upd('arn:a', 1)), 'applied');
    assert.equal(await apply(del('arn:a', 2)), 'deleted');
    assert.equal(await apply(upd('arn:a', 1, 'late1')), 'stale');
    assert.equal(await apply(upd('arn:a', 2, 'again')), 'stale', 'event at the tombstone version is stale');
    assert.ok(!sink.live('arn:a'));
    assert.equal(await apply(upd('arn:a', 3)), 'applied');
    assert.ok(sink.live('arn:a'));
  });

  it('delete v3 after delete v5 is stale', async () => {
    assert.equal(await apply(del('arn:a', 5)), 'deleted');
    assert.equal(await apply(del('arn:a', 3)), 'stale');
    assert.equal(sink.nodes.get('arn:a')?.version, 5);
  });

  it('late v1 after v3 is stale (no history-reset heuristic)', async () => {
    await apply(upd('arn:a', 3));
    assert.equal(await apply(upd('arn:a', 1)), 'stale');
    assert.equal(sink.nodes.get('arn:a')?.version, 3);
  });

  it('a failed apply is not marked processed: the retry applies for real', async () => {
    const e = evt({ type: 's3.bucket.policy.changed', eventId: 'h1', arn: 'arn:a', version: 2 });
    fetcher = new FakeFetcher(new Map([['arn:a', res('arn:a', 2)]]));
    fetcher.failTimes = 1;
    await assert.rejects(() => apply(e));
    assert.ok(!inbox.seen.has('h1'));
    assert.equal(await apply(e), 'applied');
    assert.ok(inbox.seen.has('h1'));
  });

  it('hint event whose refetch is older than the event throws and is not marked', async () => {
    fetcher = new FakeFetcher(new Map([['arn:a', res('arn:a', 3)]]));
    const e = evt({ type: 'iam.policy.attached', eventId: 'h2', arn: 'arn:a', version: 5, policyArn: 'arn:p' });
    await assert.rejects(() => apply(e), /StaleFetch|returned v3/);
    assert.ok(!inbox.seen.has('h2'));
    assert.equal(sink.upserts.length, 0);
    assert.equal(sink.deletes.length, 0);
  });
});
