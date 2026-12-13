import type { Logger } from 'pino';
import type { GraphSnapshot } from '../graph/index.js';
import { SnapshotGraph } from './snapshot.js';
import type { Detector, Finding, FindingKind } from './types.js';

export interface FindingStore {
  /**
   * Diff detector output against currently-open findings of this kind.
   * Persists the new state AND the matching finding events (outbox, same
   * transaction) and returns what changed — each problem opens once and
   * resolves once; unchanged problems produce nothing.
   */
  sync(kind: FindingKind, found: Finding[]): Promise<{ opened: Finding[]; resolved: Finding[] }>;
}

/**
 * Recompute every detector and commit open/resolve transitions (the outbox relay publishes them). Run whenever
 * the account model changes: after a scan, and after an applied event.
 */
export async function recomputeFindings(deps: {
  detectors: Detector[];
  graph: { snapshot(): Promise<GraphSnapshot> };
  store: FindingStore;
  log?: Logger;
}): Promise<{ opened: Finding[]; resolved: Finding[] }> {
  const opened: Finding[] = [];
  const resolved: Finding[] = [];
  // One in-memory snapshot per run: detectors do no per-node database reads.
  const graph = new SnapshotGraph(await deps.graph.snapshot());
  for (const detector of deps.detectors) {
    const found = await detector.detect(graph);
    const diff = await deps.store.sync(detector.kind, found);
    for (const f of diff.opened) {
      opened.push(f);
      deps.log?.debug({ kind: f.kind, arn: f.arn }, 'finding opened (committed)');
    }
    for (const f of diff.resolved) {
      resolved.push(f);
      deps.log?.debug({ kind: f.kind, arn: f.arn }, 'finding resolved (committed)');
    }
  }
  return { opened, resolved };
}
