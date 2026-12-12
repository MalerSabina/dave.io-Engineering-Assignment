import { config } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Load backend/.env when present, else the repo-root .env (both gitignored
// copies of .env.example) — so `npm run dev:*` works from either directory.
const configDir = dirname(fileURLToPath(import.meta.url)); // src/config
for (const p of [join(configDir, '../../.env'), join(configDir, '../../../.env')]) {
  if (existsSync(p)) {
    config({ path: p });
    break;
  }
}

/**
 * Typed environment. Root `../.env` (copied from `.env.example`) is the source;
 * `INVENTORY_API_URL` points at the sim from the host, or at
 * `http://inventory-sim:4000` from inside compose.
 */
const EnvSchema = z.object({
  INVENTORY_API_URL: z.string().url().default('http://localhost:4000'),
  SIM_WEBHOOK_SECRET: z.string().min(1).default('change-me-webhook-secret'),
  BACKEND_PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().default('postgres://dave:dave@localhost:5432/dave'),
  NEO4J_URI: z.string().default('bolt://localhost:7687'),
  NEO4J_USER: z.string().default('neo4j'),
  NEO4J_PASSWORD: z.string().default('neo4jneo4j'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  SCAN_INTERVAL_MINUTES: z.coerce.number().positive().default(15),
  SCAN_CONCURRENCY: z.coerce.number().int().positive().max(10).default(4),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return EnvSchema.parse(source);
}
