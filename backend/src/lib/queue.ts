import { Queue, Worker, type Job, type Processor } from 'bullmq';
import type { WebhookEvent } from '../modules/events/types.js';

export const EVENT_QUEUE_NAME = 'inventory-events';

export interface RedisOpts {
  host: string;
  port: number;
  password?: string;
}

/** Parse REDIS_URL without pulling in an extra client — BullMQ owns the connection. */
export function redisOptsFromUrl(url: string): RedisOpts {
  const u = new URL(url);
  if (u.protocol !== 'redis:') throw new Error(`REDIS_URL must use redis:// — got ${u.protocol}`);
  const opts: RedisOpts = { host: u.hostname || 'localhost', port: Number(u.port) || 6379 };
  if (u.password) opts.password = decodeURIComponent(u.password);
  return opts;
}

export function eventQueue(redisUrl: string): Queue<WebhookEvent> {
  return new Queue<WebhookEvent>(EVENT_QUEUE_NAME, { connection: redisOptsFromUrl(redisUrl) });
}

export function eventWorker(
  redisUrl: string,
  processor: Processor<WebhookEvent, string>,
): Worker<WebhookEvent, string> {
  return new Worker<WebhookEvent, string>(EVENT_QUEUE_NAME, processor, {
    connection: redisOptsFromUrl(redisUrl),
    concurrency: 5,
  });
}

export type EventJob = Job<WebhookEvent, string>;
