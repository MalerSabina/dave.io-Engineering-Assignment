/**
 * Live findings smoke: upserts a synthetic world (one of each problem kind)
 * into Neo4j, recomputes, expects all four kinds opened; deletes everything,
 * recomputes, expects all resolved; resurrects at a newer version and expects
 * everything to reopen; checks the outbox has one row per transition.
 * Cleans up nodes + findings rows. (Real sim data assertions would be
 * seed-dependent — synthetic nodes make the loop deterministic.)
 * Usage (repo root): backend/node_modules/.bin/tsx backend/scripts/findings-smoke.ts
 */
import { Pool } from 'pg';
import { loadEnv } from '../src/config/env.js';
import { GraphRepo } from '../src/modules/graph/index.js';
import type { SimResource } from '../src/modules/inventory-client/index.js';
import { DETECTORS } from '../src/modules/findings/detectors.js';
import { recomputeFindings } from '../src/modules/findings/reconcile.js';
import { clearFindings, migrateFindings, PgFindingStore } from '../src/modules/findings/store.js';

const env = loadEnv();
const pool = new Pool({ connectionString: env.DATABASE_URL });
const graph = GraphRepo.fromEnv(env);
const uid = Date.now().toString(36);

let failures = 0;
const check = (name: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!failures && !cond) failures = 1;
  else if (!cond) failures += 1;
};

function res(arn: string, type: string, id: string, attributes: Record<string, unknown>): SimResource {
  return {
    arn, id, type, region: 'us-east-1', accountId: '784985674521', tags: {},
    version: 1, lastModified: '2026-12-11T00:00:00.000Z', attributes,
  };
}

const A = (n: string) => `arn:aws:ec2:us-east-1:784985674521:${n}-${uid}`;
const vpcArn = A('vpc/vpc');
const subnetArn = A('subnet/subnet');
const igwArn = A('igw/igw');
const rtArn = A('route-table/rtb');
const roleArn = `arn:aws:iam::784985674521:role/smoke-admin-${uid}`;
const profileArn = `arn:aws:iam::784985674521:instance-profile/smoke-p-${uid}`;
const bucketArn = `arn:aws:s3:::smoke-public-${uid}`;
const volumeArn = A('volume/vol');

const world = [
  res(vpcArn, 'ec2:vpc', 'vpc-1', { VpcId: 'vpc-1' }),
  res(subnetArn, 'ec2:subnet', 'subnet-1', { SubnetId: 'subnet-1', VpcId: 'vpc-1' }),
  res(igwArn, 'ec2:internet-gateway', 'igw-1', { InternetGatewayId: 'igw-1', Attachments: [{ VpcId: 'vpc-1' }] }),
  res(rtArn, 'ec2:route-table', 'rtb-1', {
    RouteTableId: 'rtb-1', VpcId: 'vpc-1',
    Associations: [{ RouteTableAssociationId: 'a1', SubnetId: 'subnet-1', Main: false }],
    Routes: [{ DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1', State: 'active' }],
  }),
  res(roleArn, 'iam:role', 'smoke-admin', {
    RoleName: 'smoke-admin',
    AttachedPolicies: [{ PolicyName: 'AdministratorAccess', PolicyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' }],
    RolePolicyList: [],
  }),
  res(profileArn, 'iam:instance-profile', 'smoke-p', {
    Roles: [{ RoleName: 'smoke-admin', Arn: roleArn }],
  }),
  res(A('instance/i'), 'ec2:instance', 'i-1', {
    SubnetId: 'subnet-1', SecurityGroups: [],
    IamInstanceProfile: { Arn: profileArn, Id: 'X' },
  }),
  res(A('lambda/function:fn'), 'lambda:function', 'fn', { Role: roleArn }),
  res(volumeArn, 'ec2:volume', 'vol-1', { State: 'available', Attachments: [] }),
  res(bucketArn, 's3:bucket', `smoke-public-${uid}`, {
    Policy: JSON.stringify({ Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: `${bucketArn}/*` }] }),
    PublicAccessBlock: { BlockPublicAcls: false, IgnorePublicAcls: false, BlockPublicPolicy: false, RestrictPublicBuckets: false },
  }),
];

try {
  await migrateFindings(pool);
  // Setup: findings rows are global per kind — start from a clean table so
  // leftover opens from other runs can't turn into spurious resolves.
  await clearFindings(pool);
  await graph.ensureSchema();
  for (const r of world) await graph.upsertResource(r);
  // Second pass: edges now that targets exist.
  for (const r of world) await graph.upsertResource(r);

  const store = new PgFindingStore(pool);
  const recompute = () => recomputeFindings({ detectors: DETECTORS, graph, store });
  const outboxCount = async () =>
    Number((await pool.query<{ c: string }>('SELECT count(*) AS c FROM finding_outbox')).rows[0]?.c ?? 0);

  const first = await recompute();
  const kinds = new Set(first.opened.map((f) => f.kind));
  check('all four kinds opened', kinds.size === 4, [...kinds].sort().join(','));
  const admin = first.opened.find((f) => f.kind === 'admin-iam-role');
  const usedBy = (admin?.detail['usedBy'] as string[] | undefined) ?? [];
  check('admin role lists instance + lambda users', usedBy.length === 2, usedBy.join(','));

  const second = await recompute();
  check('steady state is silent', second.opened.length === 0 && second.resolved.length === 0);

  // Delete everything (soft-delete at v2): all findings resolve.
  for (const r of world) await graph.deleteResource(r.arn, 2);
  const third = await recompute();
  check('deletions resolve findings', third.resolved.length === first.opened.length, `${third.resolved.length} resolved`);
  const fourth = await recompute();
  check('post-resolve is silent', fourth.opened.length === 0 && fourth.resolved.length === 0);

  // Resurrect at v3 (two passes: the second rebuilds edges to nodes resurrected later in the first).
  for (const r of world) await graph.upsertResource({ ...r, version: 3 });
  for (const r of world) await graph.upsertResource({ ...r, version: 3 });
  const fifth = await recompute();
  const kinds2 = new Set(fifth.opened.map((f) => f.kind));
  check('reopen after resolve: all four kinds open again', kinds2.size === 4, [...kinds2].sort().join(','));
  const admin2 = fifth.opened.find((f) => f.kind === 'admin-iam-role');
  check('reopened admin role lists 2 users', ((admin2?.detail['usedBy'] as string[] | undefined) ?? []).length === 2);

  const expected = first.opened.length + third.resolved.length + fifth.opened.length;
  const rows = await outboxCount();
  check('outbox holds one row per transition', rows === expected, `${rows} rows, expected ${expected}`);
} finally {
  await graph.purge(world.map((r) => r.arn)).catch(() => 0);
  await clearFindings(pool).catch(() => undefined);
  const left = await graph.countNodes().catch(() => -1);
  check('cleanup leaves 0 nodes', left === 0, `${left} left`);
  await graph.close();
  await pool.end();
}

console.log(failures === 0 ? '\nFINDINGS SMOKE OK' : `\nFINDINGS SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
