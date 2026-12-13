import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recomputeFindings, type FindingStore } from '../src/modules/findings/reconcile.js';
import type { Detector, Finding, FindingKind } from '../src/modules/findings/types.js';

const emptyGraph = { snapshot: async () => ({ nodes: [], edges: [] }) };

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
    const deps = (found: Finding[]) => ({
      detectors: [detectorReturning(found)],
      graph: emptyGraph,
      store,
    });
    const counts = (r: { opened: Finding[]; resolved: Finding[] }) => [r.opened.length, r.resolved.length];

    assert.deepEqual(counts(await recomputeFindings(deps([bucketFinding]))), [1, 0]);
    assert.deepEqual(counts(await recomputeFindings(deps([bucketFinding]))), [0, 0]);
    assert.deepEqual(counts(await recomputeFindings(deps([]))), [0, 1]);
    assert.deepEqual(counts(await recomputeFindings(deps([]))), [0, 0]);
    // reopening after resolve is a fresh open
    assert.deepEqual(counts(await recomputeFindings(deps([bucketFinding]))), [1, 0]);
  });
});
