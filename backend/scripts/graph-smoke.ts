/**
 * Live graph smoke test — upserts real sim resources into Neo4j, verifies
 * nodes/edges + version guard, then cleans up so the shared DB is untouched.
 * Usage (repo root): NEO4J_* env from .env is used automatically,
 *   backend/node_modules/.bin/tsx backend/scripts/graph-smoke.ts
 */
import { loadEnv } from '../src/config/env.js';
import { InventoryClient } from '../src/modules/inventory-client/index.js';
import type { SimResource } from '../src/modules/inventory-client/index.js';
import { GraphRepo } from '../src/modules/graph/index.js';

const env = loadEnv();
const sim = new InventoryClient(env.INVENTORY_API_URL, { maxRetries: 6 });
const graph = new GraphRepo(env.NEO4J_URI, env.NEO4J_USER, env.NEO4J_PASSWORD);

let failures = 0;
const check = (name: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
};

const upserted: string[] = [];
try {
  await graph.ensureSchema();
  check('schema ensured', true);

  // Pull one page of several types (dependency order not needed: 2 passes).
  const wanted = [
    { type: 'iam:role' },
    { type: 'iam:instance-profile' },
    { type: 'ec2:vpc', region: 'us-east-1' },
    { type: 'ec2:subnet', region: 'us-east-1' },
    { type: 'ec2:security-group', region: 'us-east-1' },
    { type: 'ec2:route-table', region: 'us-east-1' },
    { type: 'ec2:internet-gateway', region: 'us-east-1' },
    { type: 'ec2:instance', region: 'us-east-1' },
    { type: 'lambda:function', region: 'us-east-1' },
    { type: 'ec2:volume', region: 'eu-west-1' },
  ];
  const batch = [];
  for (const p of wanted) {
    try {
      const page = await sim.listPage(p, undefined, 25);
      batch.push(...page.resources);
    } catch (err) {
      console.log(`      SKIP ${p.type}@${p.region ?? 'global'}: ${(err as Error).message}`);
    }
  }
  check('resources fetched', batch.length > 50, `${batch.length} resources`);

  // Pass 1: nodes. Pass 2: edges now that targets exist.
  for (let pass = 1; pass <= 2; pass += 1) {
    for (const r of batch) await graph.upsertResource(r);
  }
  for (const r of batch) upserted.push(r.arn);
  const nodes = await graph.countNodes();
  check('nodes stored', nodes === new Set(batch.map((r) => r.arn)).size, `${nodes} nodes`);

  const totalEdges = await graph.countEdges();
  check('edges created', totalEdges > 0, `${totalEdges} edges`);
  for (const kind of ['IN_SUBNET', 'USES_SG', 'ASSUMES_ROLE', 'USES_ROLE', 'IN_VPC'] as const) {
    const c = await graph.countEdges(kind);
    console.log(`      edges ${kind}: ${c}`);
  }
  const inSubnet = await graph.countEdges('IN_SUBNET');
  check('IN_SUBNET edges exist', inSubnet > 0, `${inSubnet}`);
  const roles = await graph.countEdges('ASSUMES_ROLE');
  check('ASSUMES_ROLE edges exist', roles > 0, `${roles}`);

  // Version guard: older version must be ignored.
  const victim = batch[0]!;
  const before = await graph.getVersion(victim.arn);
  const staleResult = await graph.upsertResource({ ...victim, version: victim.version - 1 });
  const after = await graph.getVersion(victim.arn);
  check('stale upsert ignored', staleResult === 'stale' && after === before, `result=${staleResult}`);

  // Same version → refreshed (idempotent rescan path).
  const sameResult = await graph.upsertResource(victim);
  check('same-version upsert refreshes', sameResult === 'refreshed', `result=${sameResult}`);

  // Late v1 over v5 → stale, version stays 5 (no history-reset heuristic).
  const lateArn = 'arn:dbg:late-probe';
  const base = {
    id: 'late-probe', type: 's3:bucket', region: 'us-east-1',
    accountId: '784985674521', tags: {},
    lastModified: new Date().toISOString(), attributes: {},
  } satisfies Partial<SimResource>;
  upserted.push(lateArn);
  await graph.upsertResource({ ...base, arn: lateArn, version: 5 } as SimResource);
  const lateResult = await graph.upsertResource({ ...base, arn: lateArn, version: 1 } as SimResource);
  check('late v1 over v5 is stale', lateResult === 'stale', `result=${lateResult}`);
  check('version stays 5', (await graph.getVersion(lateArn)) === 5);

  // Concurrency probe: racing v4/v5 upserts must always end at v5.
  const raceArn = 'arn:dbg:race-probe';
  upserted.push(raceArn);
  const racers: Promise<unknown>[] = [];
  for (let i = 0; i < 20; i += 1) {
    racers.push(graph.upsertResource({ ...base, id: 'race-probe', arn: raceArn, version: i % 2 === 0 ? 4 : 5 } as SimResource));
  }
  await Promise.all(racers);
  check('concurrent v4/v5 upserts end at v5', (await graph.getVersion(raceArn)) === 5, `v=${await graph.getVersion(raceArn)}`);
} finally {
  await graph.purge([...new Set(upserted)]);
  const left = await graph.countNodes();
  check('cleanup removes test nodes', left === 0, `${left} left`);
  await graph.close();
}

console.log(failures === 0 ? '\nGRAPH SMOKE OK' : `\nGRAPH SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
