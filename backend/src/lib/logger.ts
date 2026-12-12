import pino from 'pino';

/** Shared JSON logger. Every module logs through this so scans, events,
 * deletions and findings come out in one greppable shape. */
export function createLogger(name: string) {
  return pino({
    name,
    level: process.env.LOG_LEVEL ?? 'info',
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

/** Sleep helper for retry backoff. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Full jitter: random 0..ms, per AWS Architecture Blog best practice. */
export function jitter(ms: number): number {
  return Math.floor(Math.random() * (ms + 1));
}
