import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import type { PartitionOutcome, ScanJobStore } from './scanner.js';

/** Run schema.sql (IF NOT EXISTS — safe on every boot). */
export async function migrate(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

/** Test/smoke cleanup only — never call from scan paths. */
export async function clearScans(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE scan_partitions, scan_jobs RESTART IDENTITY CASCADE');
}

export class PgScanJobStore implements ScanJobStore {
  constructor(private readonly pool: Pool) {}

  async createJob(startedAt: string): Promise<number> {
    const res = await this.pool.query<{ id: number }>(
      'INSERT INTO scan_jobs (started_at) VALUES ($1) RETURNING id',
      [startedAt],
    );
    const id = res.rows[0]?.id;
    if (typeof id !== 'number') throw new Error('createJob returned no id');
    return id;
  }

  async recordPartition(jobId: number, o: PartitionOutcome): Promise<void> {
    await this.pool.query(
      `INSERT INTO scan_partitions (job_id, type, region, status, resource_count, error)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (job_id, type, region) DO UPDATE SET
         status = EXCLUDED.status,
         resource_count = EXCLUDED.resource_count,
         error = EXCLUDED.error`,
      [jobId, o.type, o.region ?? '', o.status, o.count, o.error],
    );
  }

  async finalizeJob(jobId: number, complete: boolean): Promise<void> {
    await this.pool.query(
      'UPDATE scan_jobs SET finished_at = now(), complete = $2 WHERE id = $1',
      [jobId, complete],
    );
  }
}
