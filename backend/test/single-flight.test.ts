import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { singleFlight } from '../src/lib/singleFlight.js';

describe('singleFlight', () => {
  it('coalesces 5 calls during one run into exactly 2 runs', async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sf = singleFlight(async () => {
      runs += 1;
      if (runs === 1) await gate;
    }, () => undefined);
    const ps = [sf(), sf(), sf(), sf(), sf()];
    release();
    await Promise.all(ps);
    assert.equal(runs, 2);
  });

  it('a throwing run reports the error and the next call runs again', async () => {
    let runs = 0;
    const errors: unknown[] = [];
    const sf = singleFlight(async () => {
      runs += 1;
      if (runs === 1) throw new Error('boom');
    }, (e) => errors.push(e));
    await sf();
    assert.equal(errors.length, 1);
    await sf();
    assert.equal(runs, 2);
  });

  it('resolves only after the rerun that covers the caller', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    const sf = singleFlight(async () => {
      n += 1;
      const mine = n;
      if (mine === 1) await gate;
      order.push(`run${mine}`);
    }, () => undefined);
    const first = sf();
    const second = sf().then(() => order.push('second-resolved'));
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['run1', 'run2', 'second-resolved']);
  });
});
