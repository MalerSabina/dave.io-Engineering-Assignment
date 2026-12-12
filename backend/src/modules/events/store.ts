import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export async function migrateEvents(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

/**
 * At-least-once inbox. claim() returns true exactly once per eventId —
 * concurrent duplicates race on the PK and exactly one wins.
 */
export class PgEventInbox {
  constructor(private readonly pool: Pool) {}

  async claim(eventId: string): Promise<boolean> {
    const res = await this.pool.query(
      'INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [eventId],
    );
    return (res.rowCount ?? 0) > 0;
  }
}

/** Test/dev cleanup for the events tables. */
export async function clearEvents(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE processed_events, deleted_resources');
}

export interface TombstoneStore {
  get(arn: string): Promise<number | null>;
  /** Keeps the greatest version — the high-water mark never moves backwards. */
  record(arn: string, version: number): Promise<void>;
  /** Drop the marker (history reset or operator clear). */
  clear(arn: string): Promise<void>;
}

export class PgTombstones implements TombstoneStore {
  constructor(private readonly pool: Pool) {}

  async get(arn: string): Promise<number | null> {
    const res = await this.pool.query<{ version: number }>(
      'SELECT version FROM deleted_resources WHERE arn = $1',
      [arn],
    );
    const v = res.rows[0]?.version;
    return typeof v === 'number' ? v : null;
  }

  async record(arn: string, version: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO deleted_resources (arn, version) VALUES ($1, $2)
       ON CONFLICT (arn) DO UPDATE SET
         version = GREATEST(deleted_resources.version, EXCLUDED.version),
         deleted_at = now()`,
      [arn, version],
    );
  }

  async clear(arn: string): Promise<void> {
    await this.pool.query('DELETE FROM deleted_resources WHERE arn = $1', [arn]);
  }
}
