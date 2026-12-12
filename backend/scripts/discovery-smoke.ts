/**
 * Live discovery smoke test — full scan against sim + Postgres + Neo4j,
 * then full cleanup. Expect: scan completes UNLESS the sim currently denies
 * a partition (denied slice moves by seed) — in that case complete=false
 * and zero deletions, which is the correct behavior being verified.
 * Usage (repo root): backend/node_modules/.bin/tsx backend/scripts/discovery-smoke.ts
 */
import { Pool } from 'pg';
import { loadEnv } from '../src/config/env.js';
import { createLogger } from '../src/lib/logger.js';
import { InventoryClient } from '../src/modules/inventory-client/index.js';
import { GraphRepo } from '../src/modules/graph/index.js';
import { PgScanJobStore, clearScans, migrate } from '../src/modules/discovery/db.js';
import { runScan } from '../src/modules/discovery/scanner.js';
import type { ScanSummary } from '../src/modules/discovery/scanner.js';

const env = loadEnv();
const log = createLogger('discovery-smoke');
const pool = new Pool({ connectionString: env.DATABASE_URL });

let failures = 0;
const check = (name: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
};

function printSummary(s: ScanSummary) {
  const byStatus = new Map<string, number>();
  for (const o of s.outcomes) byStatus.set(o.status, (byStatus.get(o.status) ?? 0) + 1);
  console.log(
    `      job ${s.jobId}: complete=${s.complete}, seen=${s.seen}, ` +
      `ok=${byStatus.get('ok') ?? 0} denied=${byStatus.get('denied') ?? 0} ` +
      `failed=${byStatus.get('failed') ?? 0} deleted=${s.deleted.length}`,
  );
  for (const o of s.outcomes.filter((x) => x.status !== 'ok')) {
    console.log(`      ${o.status}: ${o.type} @ ${o.region ?? 'global'} — ${o.error}`);
  }
}

let graph: GraphRepo | null = null;
try {
  await migrate(pool);
  graph = GraphRepo.fromEnv(env);
  await graph.ensureSchema();

  const summary = await runScan({
    client: new InventoryClient(env.INVENTORY_API_URL, { maxRetries: 6 }),
    sink: graph,
    store: new PgScanJobStore(pool),
    concurrency: env.SCAN_CONCURRENCY,
    log,
  });
  printSummary(summary);
  check('scan saw resources', summary.seen > 1500, `${summary.seen} resources`);
  check('all 34 partitions recorded', summary.outcomes.length === 34, `${summary.outcomes.length}`);
  if (summary.complete) {
    check('complete scan deletes nothing on fresh data', summary.deleted.length === 0, `${summary.deleted.length} deleted`);
  } else {
    check('incomplete scan deletes nothing', summary.deleted.length === 0, `${summary.deleted.length} deleted`);
  }
  const nodes = await graph.countNodes();
  check('node count matches seen', nodes === summary.seen, `${nodes} nodes`);
} finally {
  if (graph) {
    try {
      const all = await graph.listArnsOlderThan('9999-01-01T00:00:00.000Z');
      await graph.deleteMany(all);
      await clearScans(pool);
      const left = await graph.countNodes();
      check('cleanup removes test nodes', left === 0, `${left} left`);
    } finally {
      await graph.close();
    }
  }
  await pool.end();
}

console.log(failures === 0 ? '\nDISCOVERY SMOKE OK' : `\nDISCOVERY SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
