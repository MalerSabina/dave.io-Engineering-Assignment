/**
 * Live smoke test for step 0/1 — runs against the real inventory-sim.
 * Usage (from repo root): INVENTORY_API_URL=http://localhost:4000 \
 *   backend/node_modules/.bin/tsx backend/scripts/smoke.ts
 * Exits non-zero on any contract violation.
 */
import { InventoryClient } from '../src/modules/inventory-client/index.js';
import { AccessDeniedError } from '../src/modules/inventory-client/errors.js';
import { buildApi } from '../src/api.js';

const baseUrl = process.env.INVENTORY_API_URL ?? 'http://localhost:4000';
const client = new InventoryClient(baseUrl, { maxRetries: 6 });

let failures = 0;
const check = (name: string, cond: boolean, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
};

// 1. catalog
const catalog = await client.getCatalog();
check('catalog regions', catalog.regions.length === 3, catalog.regions.join(','));
check('catalog types', catalog.resourceTypes.length === 14, `${catalog.resourceTypes.length} types`);

// 2. partitions: 30 regional + 4 global = 34
const partitions = await client.listPartitions();
check('partition count = 34', partitions.length === 34, `${partitions.length}`);
const globals = partitions.filter((p) => !p.region);
check('global partitions have no region', globals.length === 4);

// 3. drain one small global partition end-to-end (paging exercised)
{
  const target = { type: 'iam:policy' };
  let pages = 0;
  let count = 0;
  const all = await client.listAll(target, {
    limit: 100,
    onPage: (page) => {
      pages += 1;
      count += page.resources.length;
      const v = page.resources[0];
      console.log(`      page ${pages}: ${page.resources.length} resources (sample v${v?.version})`);
    },
  });
  check('iam:policy drains fully', all.length === count && pages >= 1, `${count} resources, ${pages} pages`);
}

// 4. drain one small regional partition
{
  const target = { type: 'ec2:internet-gateway', region: 'us-east-1' };
  try {
    const all = await client.listAll(target, { limit: 100 });
    check('igw@us-east-1 drains', all.length > 0, `${all.length} resources`);
    check('all versions >= 1', all.every((r) => r.version >= 1));
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      console.log(`SKIP  igw@us-east-1 denied (allowed — recorded, rest continues): ${err.message}`);
    } else throw err;
  }
}

// 5. single-get round trip + 404 → null
{
  const probe = await client.listAll({ type: 'iam:policy' }, { limit: 1 });
  const arn = probe[0]?.arn;
  if (arn) {
    const one = await client.getResource(arn);
    check('single-get round trip', one?.arn === arn);
  }
  const missing = await client.getResource('arn:aws:iam::000000000000:policy/does-not-exist-xyz');
  check('single-get 404 → null', missing === null);
}

// 6. api entry point boots (in-process, no port needed)
{
  const app = buildApi();
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  check('api /healthz', res.statusCode === 200, res.body);
  await app.close();
}

console.log(failures === 0 ? '\nSMOKE OK' : `\nSMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
