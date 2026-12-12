import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recomputeFindings, type FindingStore } from '../src/modules/findings/reconcile.js';
import type { Detector, Finding, FindingEvent, FindingsGraph, FindingKind } from '../src/modules/findings/types.js';

const emptyGraph = {
  byType: async () => [],
  node: async () => null,
  byId: async () => null,
  outgoing: async () => [],
  incoming: async () => [],
} satisfies FindingsGraph;

class MemFindingStore implements FindingStore {
  open = new Map<string, Finding>(); // key: kind|arn

  async sync(kind: FindingKind, found: Finding[]) {
    const opened: Finding[] = [];
    const resolved: Finding[] = [];
    const want = new Set(found.map((f) => f.arn));
    for (const f of found) {
      const key = `${kind}|${f.arn}`;
      if (!this.open.has(key)) {
        this.open.set(key, f);
        opened.push(f);
      }
    }
    for (const [key, f] of [...this.open]) {
      if (f.kind === kind && !want.has(f.arn)) {
        this.open.delete(key);
        resolved.push(f);
      }
    }
    return { opened, resolved };
  }
}

const bucketFinding: Finding = {
  kind: 'public-s3-bucket',
  arn: 'arn:b',
  title: 't',
  detail: {},
};

function detectorReturning(found: Finding[]): Detector {
  return { kind: 'public-s3-bucket', detect: async () => found };
}

describe('recomputeFindings', () => {
  it('opens once, stays silent, resolves once', async () => {
    const store = new MemFindingStore();
    const events: FindingEvent[] = [];
    const deps = (found: Finding[]) => ({
      detectors: [detectorReturning(found)],
      graph: emptyGraph,
      store,
      publish: async (e: FindingEvent) => {
        events.push(e);
      },
    });

    let r = await recomputeFindings(deps([bucketFinding]));
    assert.equal(r.opened.length, 1);
    assert.equal(events.filter((e) => e.kind === 'finding.opened').length, 1);

    r = await recomputeFindings(deps([bucketFinding]));
    assert.deepEqual([r.opened.length, r.resolved.length], [0, 0]);
    assert.equal(events.length, 1);

    r = await recomputeFindings(deps([]));
    assert.equal(r.resolved.length, 1);
    assert.equal(events.filter((e) => e.kind === 'finding.resolved').length, 1);

    r = await recomputeFindings(deps([]));
    assert.deepEqual([r.opened.length, r.resolved.length], [0, 0]);
    assert.equal(events.length, 2);
  });
});
