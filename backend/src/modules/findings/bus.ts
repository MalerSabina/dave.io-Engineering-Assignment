import { Queue, Worker, type Processor } from 'bullmq';
import { redisOptsFromUrl } from '../../lib/queue.js';
import type { FindingEvent } from './types.js';

export const FINDINGS_QUEUE_NAME = 'finding-events';

export function findingQueue(redisUrl: string): Queue<FindingEvent> {
  return new Queue<FindingEvent>(FINDINGS_QUEUE_NAME, { connection: redisOptsFromUrl(redisUrl) });
}

export function findingWorker(
  redisUrl: string,
  processor: Processor<FindingEvent, void>,
): Worker<FindingEvent, void> {
  return new Worker<FindingEvent, void>(FINDINGS_QUEUE_NAME, processor, {
    connection: redisOptsFromUrl(redisUrl),
    concurrency: 5,
  });
}
