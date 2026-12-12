import type { FastifyError, FastifyInstance } from 'fastify';
import { createLogger } from '../lib/logger.js';

const log = createLogger('http');

/**
 * Exception filters (SUGGESTED.md `common/filters`). One error shape for the
 * whole API: 4xx surfaces the message, 5xx never leaks internals. Route
 * handlers still return their own 4xx for expected cases (bad signature,
 * malformed event); this is the safety net for everything else.
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((_req, reply) => {
    reply.code(404).send({ error: 'not found' });
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status >= 500) {
      log.error({ err, method: req.method, url: req.url }, 'unhandled request error');
    }
    reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message });
  });
}
