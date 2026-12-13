import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { pino } from 'pino';
import { createPool } from '../src/lib/db.js';

describe('createPool', () => {
  it('has pool and client error listeners so Postgres restarts cannot kill the process', async () => {
    const pool = createPool('postgres://u:p@localhost:1/db', pino({ enabled: false }));
    assert.equal(pool.listenerCount('error'), 1);
    assert.doesNotThrow(() => pool.emit('error', new Error('x')));

    const fakeClient = new EventEmitter();
    pool.emit('connect', fakeClient);
    assert.equal(fakeClient.listenerCount('error'), 1);
    assert.doesNotThrow(() => fakeClient.emit('error', new Error('x')));
    await pool.end();
  });
});
