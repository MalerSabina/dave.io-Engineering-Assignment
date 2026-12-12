/** Test/dev cleanup: remove all Resource nodes + scan rows. Never runs in prod paths. */
import { Pool } from 'pg';
import { loadEnv } from '../src/config/env.js';
import { GraphRepo } from '../src/modules/graph/index.js';
import { clearScans } from '../src/modules/discovery/db.js';
import { clearEvents } from '../src/modules/events/store.js';
import { clearFindings } from '../src/modules/findings/store.js';

const env = loadEnv();
const pool = new Pool({ connectionString: env.DATABASE_URL });
const graph = GraphRepo.fromEnv(env);
try {
  const arns = await graph.listArnsOlderThan('9999-01-01T00:00:00.000Z');
  const n = await graph.deleteMany(arns);
  await clearScans(pool);
  await clearEvents(pool);
  await clearFindings(pool);
  console.log(`cleaned ${n} nodes + scan rows`);
} finally {
  await graph.close();
  await pool.end();
}
