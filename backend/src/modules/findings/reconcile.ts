import type { Logger } from 'pino';
import type { Detector, Finding, FindingEvent, FindingsGraph, FindingKind } from './types.js';

export interface FindingStore {
  /**
   * Diff detector output against currently-open findings of this kind.
   * Persists the new state and returns what changed — each problem opens
   * once and resolves once; unchanged problems produce nothing.
   */
  sync(kind: FindingKind, found: Finding[]): Promise<{ opened: Finding[]; resolved: Finding[] }>;
}

/**
 * Recompute every detector and publish open/resolve transitions. Run whenever
 * the account model changes: after a scan, and after an applied event.
 */
export async function recomputeFindings(deps: {
  detectors: Detector[];
  graph: FindingsGraph;
  store: FindingStore;
  publish: (event: FindingEvent) => Promise<void> | void;
  log?: Logger;
}): Promise<{ opened: Finding[]; resolved: Finding[] }> {
  const opened: Finding[] = [];
  const resolved: Finding[] = [];
  for (const detector of deps.detectors) {
    const found = await detector.detect(deps.graph);
    const diff = await deps.store.sync(detector.kind, found);
    const at = new Date().toISOString();
    for (const f of diff.opened) {
      opened.push(f);
      deps.log?.debug({ kind: f.kind, arn: f.arn }, 'finding opened (published)');
      await deps.publish({ kind: 'finding.opened', finding: f, at });
    }
    for (const f of diff.resolved) {
      resolved.push(f);
      deps.log?.debug({ kind: f.kind, arn: f.arn }, 'finding resolved (published)');
      await deps.publish({ kind: 'finding.resolved', finding: f, at });
    }
  }
  return { opened, resolved };
}
