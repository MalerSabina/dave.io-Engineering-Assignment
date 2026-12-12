import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  signWebhook,
  verifyWebhookSignature,
} from '../src/modules/events/verify.js';
import { parseWebhookEvent } from '../src/modules/events/types.js';

const SECRET = 'test-secret';

describe('webhook signature', () => {
  it('sign → verify round-trips', () => {
    const ts = '2026-12-11T00:00:00.000Z';
    const body = '{"eventId":"evt_1"}';
    const sig = signWebhook(SECRET, ts, body);
    assert.ok(sig.startsWith('v1='));
    assert.equal(verifyWebhookSignature(SECRET, ts, body, sig), true);
  });

  it('rejects tampered body, wrong secret, missing fields', () => {
    const ts = '2026-12-11T00:00:00.000Z';
    const sig = signWebhook(SECRET, ts, '{"a":1}');
    assert.equal(verifyWebhookSignature(SECRET, ts, '{"a":2}', sig), false);
    assert.equal(verifyWebhookSignature('other', ts, '{"a":1}', sig), false);
    assert.equal(verifyWebhookSignature(SECRET, ts, '{"a":1}', undefined), false);
    assert.equal(verifyWebhookSignature(SECRET, undefined, '{"a":1}', sig), false);
    assert.equal(verifyWebhookSignature(SECRET, 'other-ts', '{"a":1}', sig), false);
  });

  it('format matches sim contract v1=<hex hmac of timestamp.body>', async () => {
    const { createHmac } = await import('node:crypto');
    const ts = 't';
    const raw = 'body';
    const expected = 'v1=' + createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex');
    assert.equal(signWebhook(SECRET, ts, raw), expected);
  });
});

describe('parseWebhookEvent', () => {
  const base = {
    eventId: 'evt_1',
    occurredAt: '2026-12-11T00:00:00.000Z',
    arn: 'arn:aws:s3:::b',
    resourceType: 's3:bucket',
    region: 'us-east-1',
    accountId: '1',
    version: 2,
  };

  it('accepts all six event shapes', () => {
    const resource = { arn: 'arn:aws:s3:::b', version: 2 };
    assert.equal(
      parseWebhookEvent({ ...base, type: 'resource.updated', resource }).type,
      'resource.updated',
    );
    assert.equal(
      parseWebhookEvent({ ...base, type: 'iam.policy.attached', policyArn: 'arn:p' }).type,
      'iam.policy.attached',
    );
    assert.equal(parseWebhookEvent({ ...base, type: 's3.bucket.policy.changed' }).type, 's3.bucket.policy.changed');
    assert.equal(parseWebhookEvent({ ...base, type: 'resource.deleted' }).type, 'resource.deleted');
  });

  it('rejects unknown types, bad versions, missing resource/policyArn', () => {
    assert.throws(() => parseWebhookEvent({ ...base, type: 'nope' }), /unknown event type/);
    assert.throws(() => parseWebhookEvent({ ...base, type: 'resource.deleted', version: 0 }), /version/);
    assert.throws(() => parseWebhookEvent({ ...base, type: 'resource.updated' }), /resource/);
    assert.throws(() => parseWebhookEvent({ ...base, type: 'iam.policy.detached' }), /policyArn/);
    assert.throws(() => parseWebhookEvent(null), /object/);
  });
});
