import type { SimResource } from '../inventory-client/index.js';
import type { UpsertResult, DeleteResult } from '../graph/index.js';
import type { WebhookEvent } from './types.js';

/** Narrow surface the applier needs (GraphRepo satisfies sink, InventoryClient satisfies fetcher). */
export interface EventSink {
  upsertResource(resource: SimResource, opts?: { onEqual?: 'refresh' | 'stale' }): Promise<UpsertResult>;
  deleteResource(arn: string, version: number): Promise<DeleteResult>;
}

export interface EventFetcher {
  getResource(arn: string): Promise<SimResource | null>;
}

export interface EventInbox {
  isProcessed(eventId: string): Promise<boolean>;
  /** Called only AFTER a successful apply, so a failed apply is retried for real. */
  markProcessed(eventId: string): Promise<void>;
}

/** A refetch returned an older state than the event announced (read-after-write lag). */
export class StaleFetchError extends Error {
  constructor(arn: string, fetched: number, expected: number) {
    super(`refetch of ${arn} returned v${fetched}, event announced v${expected}`);
    this.name = 'StaleFetchError';
  }
}

export type ApplyResult = UpsertResult | DeleteResult | 'duplicate';

/**
 * Apply one webhook event to the account model — the same model scans write to.
 *
 * - Already processed → 'duplicate'.
 * - Version guard lives in the graph (atomic with the write): an event at or
 *   below the stored version — or below a tombstone — is 'stale'.
 * - Hint-only events (policy attach/detach, bucket policy change) carry no
 *   state → refetch the resource; 404 → it is gone → delete at the event version.
 * - The inbox is marked last: a throw anywhere leaves the event unmarked.
 */
export async function applyEvent(
  deps: { sink: EventSink; fetcher: EventFetcher; inbox: EventInbox },
  event: WebhookEvent,
): Promise<ApplyResult> {
  const { sink, fetcher, inbox } = deps;
  if (await inbox.isProcessed(event.eventId)) return 'duplicate';

  let result: ApplyResult;
  switch (event.type) {
    case 'resource.created':
    case 'resource.updated':
      result = await sink.upsertResource(event.resource, { onEqual: 'stale' });
      break;
    case 'resource.deleted':
      result = await sink.deleteResource(event.arn, event.version);
      break;
    case 'iam.policy.attached':
    case 'iam.policy.detached':
    case 's3.bucket.policy.changed': {
      const current = await fetcher.getResource(event.arn);
      // An outdated GET must not be treated as truth: throw WITHOUT marking the
      // event processed so BullMQ retries it (10 attempts, backoff). If retries run
      // out the job lands in the failed set and the next scan catches up.
      if (current !== null && current.version < event.version) {
        throw new StaleFetchError(event.arn, current.version, event.version);
      }
      result =
        current === null
          ? await sink.deleteResource(event.arn, event.version)
          : await sink.upsertResource(current, { onEqual: 'stale' });
      break;
    }
  }
  await inbox.markProcessed(event.eventId);
  return result;
}
