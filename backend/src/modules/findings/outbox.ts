import type { Queue } from 'bullmq';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { FindingEvent } from './types.js';

const BATCH = 100;

/**
 * Drain the finding outbox into the queue WITHOUT holding a Postgres
 * transaction open across Redis calls: rows are claimed in a short transaction
 * (claimed_at, SKIP LOCKED), enqueued with jobId 'finding-<id>', then marked
 * sent. If a step fails the claim expires after a minute and the row is resent
 * (at-least-once; the jobId dedups the resend while BullMQ retains the job).
 * ORDER BY id + the single-flight relay keep events in order.
 */
export async function relayOutbox(
  pool: Pool,
  queue: Pick<Queue<FindingEvent>, 'add'>,
  log?: Logger,
): Promise<number> {
  let total = 0;
  for (;;) {
    try {
      const claimed = await pool.query<{ id: string; event: FindingEvent }>(
        `UPDATE finding_outbox SET claimed_at = now()
         WHERE id IN (
           SELECT id FROM finding_outbox
           WHERE sent_at IS NULL AND (claimed_at IS NULL OR claimed_at < now() - interval '1 minute')
           ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
         ) RETURNING id, event`,
      );
      const rows = [...claimed.rows].sort((a, b) => Number(a.id) - Number(b.id));
      for (const row of rows) {
        await queue.add(row.event.kind, row.event, {
          jobId: `finding-${row.id}`,
          removeOnComplete: 1000,
        });
      }
      if (rows.length > 0) {
        await pool.query('UPDATE finding_outbox SET sent_at = now() WHERE id = ANY($1::bigint[])', [
          rows.map((r) => r.id),
        ]);
      }
      total += rows.length;
      if (rows.length < BATCH) return total;
    } catch (err) {
      log?.error({ err }, 'finding outbox relay failed');
      return total;
    }
  }
}
