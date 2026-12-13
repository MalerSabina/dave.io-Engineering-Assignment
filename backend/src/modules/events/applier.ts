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
