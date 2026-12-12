import type { SimResource } from '../inventory-client/index.js';
import type { UpsertResult } from '../graph/index.js';
import type { WebhookEvent } from './types.js';

/** Narrow surface the applier needs (GraphRepo satisfies sink, InventoryClient satisfies fetcher). */
export interface EventSink {
  getVersion(arn: string): Promise<number | null>;
  upsertResource(resource: SimResource): Promise<UpsertResult>;
  deleteResource(arn: string): Promise<boolean>;
}

export interface EventFetcher {
  getResource(arn: string): Promise<SimResource | null>;
}

export interface EventInbox {
  /** Returns true exactly once per eventId; false = duplicate delivery. */
  claim(eventId: string): Promise<boolean>;
}

export interface TombstoneStore {
  get(arn: string): Promise<number | null>;
  record(arn: string, version: number): Promise<void>;
  clear(arn: string): Promise<void>;
}

export type ApplyResult = 'applied' | 'refreshed' | 'duplicate' | 'stale' | 'deleted' | 'reset';

/**
 * Apply one webhook event to the account model — the same model scans write to.
 *
 * - Duplicate delivery → 'duplicate' (inbox claim lost the race).
 * - Older than stored → 'stale' (out-of-order; deletes included — a delete
 *   with a lower version than the stored node must not resurrect-delete it).
 * - Hint-only events (policy attach/detach, bucket policy change) carry no
 *   state → refetch the resource; 404 → the resource is gone → delete.
 */
export async function applyEvent(
  deps: { sink: EventSink; fetcher: EventFetcher; inbox: EventInbox; tombstones: TombstoneStore },
  event: WebhookEvent,
): Promise<ApplyResult> {
  const { sink, fetcher, inbox, tombstones } = deps;
  if (!(await inbox.claim(event.eventId))) return 'duplicate';

  switch (event.type) {
    case 'resource.created':
    case 'resource.updated':
      return applyUpsert(sink, tombstones, event.version, event.resource);
    case 'resource.deleted': {
      return applyDelete(sink, tombstones, event.arn, event.version);
    }
    case 'iam.policy.attached':
    case 'iam.policy.detached':
    case 's3.bucket.policy.changed': {
      const current = await fetcher.getResource(event.arn);
      if (current === null) {
        return applyDelete(sink, tombstones, event.arn, event.version);
      }
      return applyUpsert(sink, tombstones, event.version, current);
    }
  }
}

/** Delete with reset-awareness: a v1 delete over a newer node is a new-history
 * delete, not an old one — clear the old marker, then record the new one. */
async function applyDelete(
  sink: EventSink,
  tombstones: TombstoneStore,
  arn: string,
  eventVersion: number,
): Promise<ApplyResult> {
  const stored = await sink.getVersion(arn);
  if (stored !== null && stored > eventVersion && eventVersion !== 1) return 'stale';
  if (stored !== null && stored > eventVersion) {
    await tombstones.clear(arn); // history reset: drop the old-history marker
  }
  await sink.deleteResource(arn);
  // Tombstone: a later out-of-order write at-or-below this version must
  // not resurrect the node now that its version info is gone.
  await tombstones.record(arn, eventVersion);
  return 'deleted';
}

async function applyUpsert(
  sink: EventSink,
  tombstones: TombstoneStore,
  eventVersion: number,
  resource: SimResource,
): Promise<ApplyResult> {
  const threshold = Math.max(eventVersion, resource.version);
  const stored = await sink.getVersion(resource.arn);
  if (isHistoryReset(stored, eventVersion, resource.version)) {
    // New history, not an old write: drop the old marker and force-apply.
    await tombstones.clear(resource.arn);
    return sink.upsertResource(resource);
  }
  // Stale iff the stored node is already at-or-ahead of everything we know:
  // covers duplicate delivery, out-of-order older events, and refetches that
  // raced behind a newer scan/event write.
  if (stored !== null && stored >= threshold) return 'stale';
  // Stale iff a delete marker already covers this version (late write after
  // a delete whose node — and version info — is gone).
  const tombstone = await tombstones.get(resource.arn);
  if (tombstone !== null && tombstone >= threshold) return 'stale';
  return sink.upsertResource(resource);
}

/**
 * Incoming v1 over a newer stored state means the sim restarted its history,
 * not an old write (versions increase monotonically otherwise — only v1 can
 * open a new history).
 */
function isHistoryReset(
  stored: number | null,
  eventVersion: number,
  resourceVersion: number,
): boolean {
  return (
    stored !== null &&
    stored > Math.max(eventVersion, resourceVersion) &&
    Math.min(eventVersion, resourceVersion) === 1
  );
}
