import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import type { Finding, FindingEvent, FindingKind } from './types.js';

export async function migrateFindings(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

/**
 * Test/dev cleanup. Deliberately WITHOUT `RESTART IDENTITY`: the outbox relay
 * uses jobId 'finding-' + id, and BullMQ silently ignores `add` for a jobId it
 * still retains — restarting ids would make new events vanish.
 */
export async function clearFindings(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE findings, finding_outbox');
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
    let failed: unknown;
    try {
      await client.query('BEGIN');
      // Serialise concurrent syncs of one kind (also across processes).
      await client.query("SELECT pg_advisory_xact_lock(hashtext('findings:' || $1::text))", [kind]);
      const at = new Date().toISOString();
      const emit = (e: FindingEvent) =>
        client.query('INSERT INTO finding_outbox (event) VALUES ($1)', [JSON.stringify(e)]);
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
          // Reopening a resolved problem hits the (kind, arn) PK: upsert it back to open.
          await client.query(
            `INSERT INTO findings (kind, arn, status, detail) VALUES ($1, $2, 'open', $3)
             ON CONFLICT (kind, arn) DO UPDATE SET
               status = 'open', resolved_at = NULL, first_seen = now(), last_seen = now(),
               detail = EXCLUDED.detail`,
            [kind, f.arn, detail],
          );
          await emit({ kind: 'finding.opened', finding: f, at });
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
          const finding = toFinding(kind, arn, detail);
          await emit({ kind: 'finding.resolved', finding, at });
          resolved.push(finding);
        }
      }
      await client.query('COMMIT');
      return { opened, resolved };
    } catch (err) {
      failed = err;
      await client.query('ROLLBACK').catch(() => undefined); // never mask the original error
      throw err;
    } finally {
      // Passing an error makes the pool destroy the (possibly broken) client.
      client.release(failed === undefined ? undefined : failed instanceof Error ? failed : true);
    }
  }
}
