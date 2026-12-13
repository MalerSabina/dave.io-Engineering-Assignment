import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { owedSingleFlight } from '../src/lib/owedSingleFlight.js';

describe('owedSingleFlight', () => {
  it('a failed run is owed, reports once, and does not reject', async () => {
    const errors: unknown[] = [];
    const f = owedSingleFlight(async () => { throw new Error('boom'); }, (e) => errors.push(e));
    await f.run();
    assert.equal(f.isOwed(), true);
    assert.equal(errors.length, 1);
  });

  it('the next successful run clears owed', async () => {
    let n = 0;
    const f = owedSingleFlight(async () => { n += 1; if (n === 1) throw new Error('boom'); }, () => undefined);
    await f.run();
    assert.equal(f.isOwed(), true);
    await f.run();
    assert.equal(f.isOwed(), false);
  });

  it('a failure followed by a coalesced rerun that succeeds is not owed', async () => {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = owedSingleFlight(async () => {
      n += 1;
      if (n === 1) {
        await gate;
        throw new Error('boom');
      }
    }, () => undefined);
    const ps = [f.run(), f.run()];
    release();
    await Promise.all(ps);
    assert.equal(n, 2);
    assert.equal(f.isOwed(), false);
  });

  it('a success is not owed', async () => {
    const f = owedSingleFlight(async () => undefined, () => undefined);
    await f.run();
    assert.equal(f.isOwed(), false);
  });
});
