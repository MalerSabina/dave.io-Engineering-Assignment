import { Pool } from 'pg';
import type { Logger } from 'pino';

/** Shared Postgres pool with timeouts and error listeners (an unhandled 'error' would kill the process). */
export function createPool(connectionString: string, log: Logger): Pool {
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000, // server-side: cancels cleanly, fires first
    query_timeout: 35_000, // client-side backstop if the server is silent
    idle_in_transaction_session_timeout: 60_000,
  });
  // Idle clients: pg-pool removes the client and re-emits here.
  pool.on('error', (err) => log.error({ err }, 'idle postgres client error'));
  // Checked-out clients between queries (e.g. relay awaiting Redis mid-transaction):
  // without a listener an 'error' on them is uncaught and kills the process.
  pool.on('connect', (client) => {
    client.on('error', (err) => log.warn({ err }, 'postgres client error'));
  });
  return pool;
}
