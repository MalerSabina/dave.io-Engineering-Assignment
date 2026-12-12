import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerErrorHandling } from '../src/common/filters.js';
import { registerHealthRoutes } from '../src/modules/health/index.js';

describe('common http plumbing', () => {
  it('unknown routes → 404 shape, thrown 500s stay opaque', async () => {
    const app = Fastify();
    registerErrorHandling(app);
    app.get('/boom', async () => {
      throw new Error('secret stack');
    });
    assert.deepEqual((await app.inject({ method: 'GET', url: '/nope' })).json(), {
      error: 'not found',
    });
    const boom = await app.inject({ method: 'GET', url: '/boom' });
    assert.equal(boom.statusCode, 500);
    assert.deepEqual(boom.json(), { error: 'internal error' });
    await app.close();
  });

  it('readyz reports per-dep status (503 when a dep is down)', async () => {
    const app = Fastify();
    registerHealthRoutes(app, [
      { name: 'a', check: async () => undefined },
      {
        name: 'b',
        check: async () => {
          throw new Error('down');
        },
      },
    ]);
    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    assert.equal(ready.statusCode, 503);
    assert.deepEqual(ready.json(), { ok: false, deps: { a: 'up', b: 'down' } });
    await app.close();
  });
});
