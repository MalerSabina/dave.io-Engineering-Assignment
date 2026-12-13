/**
 * Test/dev reset: wipe the account model, scan rows, event inbox, findings,
 * outbox, and both queues. Run with the worker STOPPED (see backend/README.md
 * "Restart workflow"). Never runs in prod paths.
 */
import { Pool } from 'pg';
import { loadEnv } from '../src/config/env.js';
import { eventQueue } from '../src/lib/queue.js';
import { GraphRepo } from '../src/modules/graph/index.js';
import { clearScans, migrate } from '../src/modules/discovery/db.js';
import { clearEvents, migrateEvents } from '../src/modules/events/store.js';
import { findingQueue } from '../src/modules/findings/bus.js';
import { clearFindings, migrateFindings } from '../src/modules/findings/store.js';

const env = loadEnv();
const pool = new Pool({ connectionString: env.DATABASE_URL });
const graph = GraphRepo.fromEnv(env);
const events = eventQueue(env.REDIS_URL);
const findings = findingQueue(env.REDIS_URL);
try {
  // Tables may not exist yet on first deploy of a schema change.
  await migrate(pool);
  await migrateEvents(pool);
  await migrateFindings(pool);
  const n = await graph.purgeAll();
  await clearScans(pool);
  await clearEvents(pool);
  await clearFindings(pool);
  await events.obliterate({ force: true });
  await findings.obliterate({ force: true });
  console.log(`cleaned ${n} nodes + scan/event/finding rows + queues`);
} finally {
  await events.close();
  await findings.close();
  await graph.close();
  await pool.end();
}
