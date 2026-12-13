import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export async function migrateEvents(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

/**
 * At-least-once inbox. isProcessed() is checked before applying; markProcessed()
 * runs only after a successful apply (idempotent insert).
 */
export class PgEventInbox {
  constructor(private readonly pool: Pool) {}

  async isProcessed(eventId: string): Promise<boolean> {
    const res = await this.pool.query('SELECT 1 FROM processed_events WHERE event_id = $1', [eventId]);
    return (res.rowCount ?? 0) > 0;
  }

  async markProcessed(eventId: string): Promise<void> {
    await this.pool.query('INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      eventId,
    ]);
  }
}

/** Test/dev cleanup for the events table. */
export async function clearEvents(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE processed_events');
}
