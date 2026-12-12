import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccessDeniedError,
  FatalSimError,
  InventoryClient,
  RetryableError,
  buildPartitions,
  partitionKey,
} from '../src/modules/inventory-client/index.js';

/** Minimal stub Response for client tests (no sim needed). */
function stubResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  } as unknown as Response;
}

const resource = (arn: string, n = 1) => ({
  arn,
  id: `id-${n}`,
  type: 's3:bucket',
  region: 'eu-west-1',
  accountId: '784985674521',
  tags: {},
  version: 1,
  lastModified: '2025-12-10T00:00:00.000Z',
  attributes: {},
});

describe('buildPartitions', () => {
  it('expands regional types per region and globals once', () => {
    const parts = buildPartitions({
      regions: ['us-east-1', 'eu-west-1', 'ap-southeast-2'],
      resourceTypes: [
        { type: 'ec2:instance', scope: 'regional' },
        { type: 's3:bucket', scope: 'global' },
      ],
    });
    assert.deepEqual(parts, [
      { type: 'ec2:instance', region: 'us-east-1' },
      { type: 'ec2:instance', region: 'eu-west-1' },
      { type: 'ec2:instance', region: 'ap-southeast-2' },
      { type: 's3:bucket' },
    ]);
  });

  it('produces 34 partitions for the live catalog shape', () => {
    const parts = buildPartitions({
      regions: ['us-east-1', 'eu-west-1', 'ap-southeast-2'],
      resourceTypes: [
        ...['ec2:vpc', 'ec2:subnet', 'ec2:route-table', 'ec2:internet-gateway',
          'ec2:security-group', 'ec2:instance', 'ec2:volume', 'ec2:address',
          'rds:db-instance', 'lambda:function'].map((type) => ({ type, scope: 'regional' as const })),
        ...['s3:bucket', 'iam:role', 'iam:policy', 'iam:instance-profile']
          .map((type) => ({ type, scope: 'global' as const })),
      ],
    });
    assert.equal(parts.length, 34);
  });

  it('partitionKey labels global partitions', () => {
    assert.equal(partitionKey({ type: 's3:bucket' }), 's3:bucket @ global');
    assert.equal(
      partitionKey({ type: 'ec2:instance', region: 'us-east-1' }),
      'ec2:instance @ us-east-1',
    );
  });
});

describe('InventoryClient.listPage', () => {
  it('rejects out-of-range limits without calling the sim', async () => {
    let calls = 0;
    const client = new InventoryClient('http://x', {
      fetchImpl: (async () => { calls += 1; return stubResponse(200, {}); }) as typeof fetch,
    });
    await assert.rejects(() => client.listPage({ type: 's3:bucket' }, undefined, 101), FatalSimError);
    assert.equal(calls, 0);
  });

  it('follows nextCursor to the last page', async () => {
    const pages = [
      stubResponse(200, { resources: [resource('arn:1', 1)], nextCursor: 'c1' }),
      stubResponse(200, { resources: [resource('arn:2', 2)], nextCursor: null }),
    ];
    let i = 0;
    const client = new InventoryClient('http://x', {
      fetchImpl: (async () => pages[i++ % pages.length]!) as typeof fetch,
    });
    const all = await client.listAll({ type: 's3:bucket' });
    assert.deepEqual(all.map((r) => r.arn), ['arn:1', 'arn:2']);
  });

  it('retries 429 then succeeds', async () => {
    const calls: string[] = [];
    const client = new InventoryClient('http://x', {
      baseDelayMs: 1,
      maxDelayMs: 5,
      fetchImpl: (async (url: string | URL | Request) => {
        calls.push(String(url));
        if (calls.length === 1) return stubResponse(429, { error: 'x' }, { 'retry-after': '0' });
        return stubResponse(200, { resources: [], nextCursor: null });
      }) as typeof fetch,
    });
    const page = await client.listPage({ type: 's3:bucket' });
    assert.deepEqual(page.resources, []);
    assert.equal(calls.length, 2);
  });

  it('maps 403 to AccessDeniedError (skip, do not retry)', async () => {
    let calls = 0;
    const client = new InventoryClient('http://x', {
      fetchImpl: (async () => {
        calls += 1;
        return stubResponse(403, { error: 'AccessDenied' });
      }) as typeof fetch,
    });
    await assert.rejects(() => client.listAll({ type: 'ec2:volume', region: 'us-east-1' }), AccessDeniedError);
    assert.equal(calls, 1);
  });

  it('gives up on persistent 500s with RetryableError', async () => {
    const client = new InventoryClient('http://x', {
      maxRetries: 2,
      baseDelayMs: 1,
      maxDelayMs: 5,
      fetchImpl: (async () => stubResponse(503, { error: 'x' })) as typeof fetch,
    });
    await assert.rejects(() => client.listPage({ type: 'ec2:instance', region: 'us-east-1' }), RetryableError);
  });
});

describe('InventoryClient.getResource', () => {
  it('returns null on 404', async () => {
    const client = new InventoryClient('http://x', {
      fetchImpl: (async () => stubResponse(404, { error: 'NotFound' })) as typeof fetch,
    });
    assert.equal(await client.getResource('arn:aws:s3:::gone'), null);
  });

  it('URL-encodes the ARN', async () => {
    let seen = '';
    const client = new InventoryClient('http://x', {
      fetchImpl: (async (url: string | URL | Request) => {
        seen = String(url);
        return stubResponse(200, resource('arn:1'));
      }) as typeof fetch,
    });
    await client.getResource('arn:aws:s3:::my bucket');
    assert.ok(seen.includes('arn%3Aaws%3As3%3A%3A%3Amy%20bucket'), seen);
  });
});
