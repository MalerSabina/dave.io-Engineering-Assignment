/**
 * Live events smoke test: POSTs signed fake events to a running api and polls
 * Neo4j until the worker applies them. Requires redis + api + worker running
 * (see backend/README.md). Cleans up after itself via delete events.
 * Usage (repo root): backend/node_modules/.bin/tsx backend/scripts/events-smoke.ts
 */
import { loadEnv } from '../src/config/env.js';
import { GraphRepo } from '../src/modules/graph/index.js';
import { signWebhook } from '../src/modules/events/verify.js';

const env = loadEnv();
const API = `http://localhost:${env.BACKEND_PORT}`;
const graph = new GraphRepo(env.NEO4J_URI, env.NEO4J_USER, env.NEO4J_PASSWORD);

let failures = 0;
const check = (name: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
};

const uid = Date.now().toString(36);
const arn = `arn:aws:s3:::smoke-bucket-${uid}`;

async function postEvent(event: Record<string, unknown>): Promise<number> {
  const raw = JSON.stringify(event);
  const timestamp = new Date().toISOString();
  const res = await fetch(`${API}/webhooks/inventory`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim-event-id': event['eventId'] as string,
      'x-sim-timestamp': timestamp,
      'x-sim-signature': signWebhook(env.SIM_WEBHOOK_SECRET, timestamp, raw),
    },
    body: raw,
  });
  return res.status;
}

async function waitFor(arnToFind: string, present: boolean, timeoutMs = 15000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const node = await graph.getNode(arnToFind);
    if ((node !== null) === present) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

try {
  const health = await fetch(`${API}/healthz`).then((r) => r.ok).catch(() => false);
  if (!health) {
    console.log('SKIP  api not reachable — start redis + api + worker first (see backend/README.md)');
    process.exit(2);
  }
  check('api reachable', true);

  // 1. bad signature → 401, nothing enqueued
  const badRes = await fetch(`${API}/webhooks/inventory`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim-event-id': 'evt_bad',
      'x-sim-timestamp': new Date().toISOString(),
      'x-sim-signature': 'v1=deadbeef',
    },
    body: JSON.stringify({ eventId: 'evt_bad' }),
  });
  check('bad signature → 401', badRes.status === 401, `got ${badRes.status}`);

  // 2. resource.created v1 → applied
  const created = {
    eventId: `evt_smoke_create_${uid}`,
    type: 'resource.created',
    occurredAt: new Date().toISOString(),
    arn,
    resourceType: 's3:bucket',
    region: 'us-east-1',
    accountId: '784985674521',
    version: 1,
    resource: {
      arn, id: `smoke-bucket-${uid}`, type: 's3:bucket', region: 'us-east-1',
      accountId: '784985674521', tags: {}, version: 1,
      lastModified: new Date().toISOString(),
      attributes: { Name: `smoke-bucket-${uid}`, Policy: null },
    },
  };
  check('created → 202', (await postEvent(created)) === 202);
  check('created applied to graph', await waitFor(arn, true));

  // 3. duplicate delivery → still exactly one application (version unchanged)
  check('duplicate → 202', (await postEvent({ ...created, eventId: created.eventId })) === 202);
  await new Promise((r) => setTimeout(r, 2000));
  const node = await graph.getNode(arn);
  check('duplicate did not corrupt', node !== null && Number(node['version']) === 1);

  // 4. resource.deleted v2 → gone
  const deleted = {
    eventId: `evt_smoke_delete_${uid}`,
    type: 'resource.deleted',
    occurredAt: new Date().toISOString(),
    arn, resourceType: 's3:bucket', region: 'us-east-1',
    accountId: '784985674521', version: 2,
  };
  check('deleted → 202', (await postEvent(deleted)) === 202);
  check('deleted removed from graph', await waitFor(arn, false));

  // 5. out-of-order older update v1 → ignored (stays deleted)
  const stale = { ...created, eventId: `evt_smoke_stale_${uid}`, type: 'resource.updated', version: 1 };
  check('stale → 202 (accepted, ignored by worker)', (await postEvent(stale)) === 202);
  await new Promise((r) => setTimeout(r, 2000));
  check('stale did not resurrect', !(await graph.getNode(arn)));

  // 5b. event AT the tombstone version (v2) must not resurrect either.
  const atTomb = { ...created, eventId: `evt_smoke_tomb_${uid}`, type: 'resource.updated', version: 2 };
  atTomb.resource = { ...created.resource, version: 2 };
  check('tombstone-version event → 202', (await postEvent(atTomb)) === 202);
  await new Promise((r) => setTimeout(r, 2000));
  check('tombstone-version event did not resurrect', !(await graph.getNode(arn)));

  // 6. late v1 after v5 → stale, version stays 5 (no history-reset heuristic).
  const lateArn = `arn:aws:s3:::smoke-late-${uid}`;
  const mkLate = (version: number, eventId: string) => ({
    eventId,
    type: 'resource.updated',
    occurredAt: new Date().toISOString(),
    arn: lateArn,
    resourceType: 's3:bucket',
    region: 'us-east-1',
    accountId: '784985674521',
    version,
    resource: {
      arn: lateArn, id: `smoke-late-${uid}`, type: 's3:bucket', region: 'us-east-1',
      accountId: '784985674521', tags: {}, version,
      lastModified: new Date().toISOString(),
      attributes: { Name: `smoke-late-${uid}` },
    },
  });
  const waitVersion = async (want: number, timeoutMs = 15000): Promise<number | null> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const n = await graph.getNode(lateArn);
      if (n && Number(n['version']) === want) return want;
      await new Promise((r) => setTimeout(r, 500));
    }
    const n = await graph.getNode(lateArn);
    return n ? Number(n['version']) : null;
  };
  check('late v5 → 202', (await postEvent(mkLate(5, `evt_smoke_late5_${uid}`))) === 202);
  check('late v5 applied', (await waitVersion(5)) === 5);
  check('late v1 → 202', (await postEvent(mkLate(1, `evt_smoke_late1_${uid}`))) === 202);
  await new Promise((r) => setTimeout(r, 2000));
  check('late v1 ignored: version stays 5', (await waitVersion(5, 1000)) === 5);
} finally {
  await graph.purge([arn, `arn:aws:s3:::smoke-late-${uid}`]).catch(() => 0);
  await graph.close();
}

console.log(failures === 0 ? '\nEVENTS SMOKE OK' : `\nEVENTS SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
