import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decideDelete, decideUpsert } from '../src/modules/graph/guard.js';

describe('decideUpsert', () => {
  const cases: [number | null, boolean, number, 'refresh' | 'stale', string][] = [
    [null, false, 1, 'refresh', 'applied'],
    [null, false, 1, 'stale', 'applied'],
    [3, false, 4, 'stale', 'applied'],
    [3, true, 4, 'stale', 'applied'],
    [3, false, 3, 'refresh', 'refreshed'],
    [3, false, 3, 'stale', 'stale'],
    [3, true, 3, 'refresh', 'applied'], // scan resurrects a tombstone it sees live
    [3, true, 3, 'stale', 'stale'],
    [3, false, 2, 'refresh', 'stale'],
    [3, true, 2, 'stale', 'stale'],
    [3, false, 1, 'refresh', 'stale'], // late v1 over newer: no reset heuristic
  ];
  for (const [prev, deleted, v, onEqual, want] of cases) {
    it(`prev=${prev} deleted=${deleted} v=${v} onEqual=${onEqual} → ${want}`, () => {
      assert.equal(decideUpsert(prev, deleted, v, onEqual), want);
    });
  }
});

describe('decideDelete', () => {
  const cases: [number | null, boolean, number, string][] = [
    [null, false, 2, 'deleted'],
    [3, false, 4, 'deleted'],
    [3, false, 3, 'deleted'],
    [5, false, 3, 'stale'],
    [3, true, 3, 'stale'],
    [5, true, 3, 'stale'],
    [3, true, 4, 'deleted'],
  ];
  for (const [prev, deleted, v, want] of cases) {
    it(`prev=${prev} deleted=${deleted} v=${v} → ${want}`, () => {
      assert.equal(decideDelete(prev, deleted, v), want);
    });
  }
});
