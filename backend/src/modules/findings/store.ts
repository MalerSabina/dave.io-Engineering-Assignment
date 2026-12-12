import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import type { Finding, FindingKind } from './types.js';

export async function migrateFindings(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

/** Test/dev cleanup for the findings table. */
export async function clearFindings(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE findings');
}

interface FindingRow {
  arn: string;
  detail: { title?: string } & Record<string, unknown>;
}

function toFinding(kind: FindingKind, arn: string, detail: FindingRow['detail']): Finding {
  const { title, ...rest } = detail;
  return { kind, arn, title: typeof title === 'string' ? title : arn, detail: rest };
}

/** Postgres-backed open/resolved tracking. sync() runs in one transaction. */
export class PgFindingStore {
  constructor(private readonly pool: Pool) {}

  async sync(
    kind: FindingKind,
    found: Finding[],
  ): Promise<{ opened: Finding[]; resolved: Finding[] }> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query<FindingRow>(
        "SELECT arn, detail FROM findings WHERE kind = $1 AND status = 'open'",
        [kind],
      );
      const open = new Map(cur.rows.map((r) => [r.arn, r.detail]));
      const want = new Map(found.map((f) => [f.arn, f]));
      const opened: Finding[] = [];
      const resolved: Finding[] = [];

      for (const f of found) {
        const detail = JSON.stringify({ title: f.title, ...f.detail });
        if (!open.has(f.arn)) {
          await client.query(
            "INSERT INTO findings (kind, arn, status, detail) VALUES ($1, $2, 'open', $3)",
            [kind, f.arn, detail],
          );
          opened.push(f);
        } else {
          await client.query(
            'UPDATE findings SET last_seen = now(), detail = $3 WHERE kind = $1 AND arn = $2',
            [kind, f.arn, detail],
          );
        }
      }
      for (const [arn, detail] of open) {
        if (!want.has(arn)) {
          await client.query(
            "UPDATE findings SET status = 'resolved', resolved_at = now() WHERE kind = $1 AND arn = $2",
            [kind, arn],
          );
          resolved.push(toFinding(kind, arn, detail));
        }
      }
      await client.query('COMMIT');
      return { opened, resolved };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
