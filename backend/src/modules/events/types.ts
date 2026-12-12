import type { SimResource } from '../inventory-client/index.js';

export type WebhookEventType =
  | 'resource.created'
  | 'resource.updated'
  | 'iam.policy.attached'
  | 'iam.policy.detached'
  | 's3.bucket.policy.changed'
  | 'resource.deleted';

interface EventBase {
  eventId: string;
  type: WebhookEventType;
  occurredAt: string;
  arn: string;
  resourceType: string;
  region: string;
  accountId: string;
  version: number;
}

export interface ResourceEvent extends EventBase {
  type: 'resource.created' | 'resource.updated';
  resource: SimResource;
}

export interface PolicyRefEvent extends EventBase {
  type: 'iam.policy.attached' | 'iam.policy.detached';
  policyArn: string;
}

export interface HintEvent extends EventBase {
  type: 's3.bucket.policy.changed';
}

export interface DeleteEvent extends EventBase {
  type: 'resource.deleted';
}

export type WebhookEvent = ResourceEvent | PolicyRefEvent | HintEvent | DeleteEvent;

const EVENT_TYPES: WebhookEventType[] = [
  'resource.created',
  'resource.updated',
  'iam.policy.attached',
  'iam.policy.detached',
  's3.bucket.policy.changed',
  'resource.deleted',
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/**
 * Validate + narrow the parsed webhook body. Throws on anything malformed —
 * the receiver turns this into a 400 (sim bug, not our bug; never enqueue).
 */
export function parseWebhookEvent(body: unknown): WebhookEvent {
  if (!isRecord(body)) throw new Error('event body must be an object');
  const str = (k: string): string => {
    const v = body[k];
    if (typeof v !== 'string' || v.length === 0) throw new Error(`event.${k} must be a non-empty string`);
    return v;
  };
  const type = str('type');
  if (!(EVENT_TYPES as string[]).includes(type)) throw new Error(`unknown event type: ${type}`);
  const version = body['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new Error('event.version must be a positive integer');
  }
  const base = {
    eventId: str('eventId'),
    type: type as WebhookEventType,
    occurredAt: str('occurredAt'),
    arn: str('arn'),
    resourceType: str('resourceType'),
    region: str('region'),
    accountId: str('accountId'),
    version,
  };
  switch (base.type) {
    case 'resource.created':
    case 'resource.updated': {
      const resource = body['resource'];
      if (!isRecord(resource) || typeof resource['arn'] !== 'string') {
        throw new Error('resource.* events must carry a resource object');
      }
      return { ...base, type: base.type, resource: resource as unknown as SimResource };
    }
    case 'iam.policy.attached':
    case 'iam.policy.detached': {
      const policyArn = body['policyArn'];
      if (typeof policyArn !== 'string' || policyArn.length === 0) {
        throw new Error('policy events must carry policyArn');
      }
      return { ...base, type: base.type, policyArn };
    }
    case 's3.bucket.policy.changed':
      return { ...base, type: base.type };
    case 'resource.deleted':
      return { ...base, type: base.type };
  }
}
