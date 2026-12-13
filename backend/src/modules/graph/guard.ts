/**
 * Pure version-guard decisions (no neo4j import) — shared by GraphRepo and
 * the test fakes so both follow the same rules.
 *
 * A deleted node stays in the graph as a soft-deleted tombstone that keeps its
 * version, so a late write at-or-below that version can never resurrect it.
 */
export type UpsertDecision = 'applied' | 'refreshed' | 'stale';
export type DeleteDecision = 'deleted' | 'stale';

/**
 * onEqual says what an incoming write at the SAME version means:
 * - 'refresh' (scans): the node is re-confirmed; if it was a tombstone the
 *   scan saw it live, so it is resurrected.
 * - 'stale' (events): same version = redelivery of something already seen.
 */
export function decideUpsert(
  prev: number | null,
  deleted: boolean,
  v: number,
  onEqual: 'refresh' | 'stale',
): UpsertDecision {
  if (prev === null || v > prev) return 'applied';
  if (v === prev) {
    if (onEqual === 'stale') return 'stale';
    return deleted ? 'applied' : 'refreshed';
  }
  return 'stale';
}

export function decideDelete(prev: number | null, deleted: boolean, v: number): DeleteDecision {
  if (prev === null) return 'deleted'; // unknown ARN: leave a bare tombstone
  // The sim bumps the version on deletion, so a delete at an equal version is not newer.
  if (!deleted && prev >= v) return 'stale';
  if (deleted && prev >= v) return 'stale';
  return 'deleted';
}
