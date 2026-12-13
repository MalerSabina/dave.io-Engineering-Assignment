import type { Queue } from 'bullmq';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { FindingEvent } from './types.js';

const BATCH = 100;

/**
 * Drain the finding outbox into the queue. Each batch is one transaction:
 * lock unsent rows (SKIP LOCKED, so relays never double-pick), enqueue with
 * jobId 'finding-<id>', mark sent, commit. A crash between enqueue and commit
 * re-sends the batch (at-least-once); the jobId dedups while BullMQ retains it.
 */
export async function relayOutbox(
  pool: Pool,
  queue: Pick<Queue<FindingEvent>, 'add'>,
  log?: Logger,
): Promise<number> {
  let total = 0;
  for (;;) {
    const client = await pool.connect();
    let n = 0;
    let failed: unknown;
    try {
      await client.query('BEGIN');
      const res = await client.query<{ id: string; event: FindingEvent }>(
        `SELECT id, event FROM finding_outbox WHERE sent_at IS NULL
         ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`,
      );
      n = res.rows.length;
      for (const row of res.rows) {
        await queue.add(row.event.kind, row.event, {
          jobId: `finding-${row.id}`,
          removeOnComplete: 1000,
        });
      }
      if (n > 0) {
        await client.query('UPDATE finding_outbox SET sent_at = now() WHERE id = ANY($1::bigint[])', [
          res.rows.map((r) => r.id),
        ]);
      }
      await client.query('COMMIT');
    } catch (err) {
      failed = err;
      await client.query('ROLLBACK').catch(() => undefined);
      log?.error({ err }, 'finding outbox relay failed');
      return total;
    } finally {
      client.release(failed === undefined ? undefined : failed instanceof Error ? failed : true);
    }
    total += n;
    if (n < BATCH) return total;
  }
}
