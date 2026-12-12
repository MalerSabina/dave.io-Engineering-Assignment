import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import type { Counter } from 'prom-client';

declare module 'fastify' {
  interface FastifyRequest {
    startedAt?: number;
  }
}

/**
 * Logging/timing interceptors (SUGGESTED.md `common/interceptors`). One JSON
 * line per request plus an optional Prometheus counter. Route labels use the
 * matched pattern (falling back to the path) so cardinality stays bounded.
 */
export function registerRequestLogging(
  app: FastifyInstance,
  log: Logger,
  httpRequests?: Counter<string>,
): void {
  app.addHook('onRequest', (req: FastifyRequest, _reply, done) => {
    req.startedAt = Date.now();
    done();
  });

  app.addHook('onResponse', (req, reply, done) => {
    log.info(
      {
        method: req.method,
        url: req.url,
        status: reply.statusCode,
        durationMs: Date.now() - (req.startedAt ?? Date.now()),
      },
      'request',
    );
    httpRequests?.inc({
      method: req.method,
      route: req.routeOptions?.url ?? req.url.split('?')[0],
      status: String(reply.statusCode),
    });
    done();
  });
}
