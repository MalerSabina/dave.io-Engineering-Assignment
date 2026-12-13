# Backend

TypeScript service (Fastify + plain modules) that scans `inventory-sim`, applies
webhook change events, stores one account model, and raises findings. Module
layout follows `SUGGESTED.md`; framework choice and rationale are in
[`DESIGN.md`](./DESIGN.md) (Fastify + BullMQ/Redis + Postgres + Neo4j).

## Module ownership (do not cross)

| Folder | Owns | May import |
|---|---|---|
| `src/modules/inventory-client` | **only** code that calls the sim API: paging, retries, `Retry-After`, error mapping | `config`, `lib` |
| `src/modules/discovery` | scan orchestration, `scan_jobs` rows, concurrency | `inventory-client`, `graph`, `pg` |
| `src/modules/ingest` | per-service attribute→edge mappers (new type = new case in its service file) | `graph` types (type-only) |
| `src/modules/graph` | **only** place that talks to Neo4j (+ detector reads) | `config`, `lib`, `ingest` mappers |
| `src/modules/events` | webhook verify → enqueue → apply (inbox marked after apply) via the graph's atomic version guard | `inventory-client`, `graph`, queue |
| `src/modules/findings` | detector registry + open/resolved diff + finding-events bus | `graph` reads |
| `src/modules/health` | liveness + readiness probes | injected checkers only |
| `src/common` | error shape (`filters`) + request timing (`interceptors`); validation lives per-module | `lib` |

## Run locally (from repo root)

```bash
cp .env.example .env          # once; you already have one — skip if present
docker compose up -d          # sim + postgres + neo4j + redis + api + worker
curl -s http://localhost:4000/v1/catalog | head -c 300   # sim is up
curl -s http://localhost:3000/healthz     # {"ok":true}  (api)
curl -s http://localhost:3000/readyz      # deps: postgres/neo4j/redis/sim

cd backend && npm install     # once / after package.json changes
npm run typecheck             # strict TS check
npm test                      # unit tests (stubbed fetch, in-memory model) — no sim needed
npm run clean                 # reset all backend state (stop the worker first)
```

Live smoke test against the sim (catalog → 34 partitions → drain sample
partitions → single-get round-trip → `/healthz`):

```bash
# from repo root:
INVENTORY_API_URL=http://localhost:4000 backend/node_modules/.bin/tsx backend/scripts/smoke.ts
# expected: all PASS + SMOKE OK
```

Backend services (all compose-managed by default):

```bash
cd backend && npm run dev:api     # webhook receiver on BACKEND_PORT (default 3000)
cd backend && npm run dev:worker  # boot scan + scheduled rescans + event worker + findings
```
Host-run services need the infra up (`docker compose up -d postgres neo4j redis inventory-sim`)
and `backend/.env` or repo-root `.env` (auto-discovered from either directory).

Useful while developing:

```bash
curl -s "http://localhost:4000/v1/resources?type=s3:bucket&limit=1" | head -c 500
curl -s http://localhost:4000/v1/events   # recent change-event feed
docker compose restart inventory-sim      # fresh timeline — then follow the Restart workflow below
docker compose logs -f inventory-sim
```

Ports: sim `4000`, backend `3000`, Postgres `5432`, Neo4j `7474` (browser) /
`7687` (bolt). Observability: `GET /metrics` (Prometheus; queue depths, open
findings, last scan — live from Redis/Postgres). Compose points the sim at the composed api
(`SIM_WEBHOOK_URL=http://api:3000/webhooks/inventory` default in compose);
for a host-run backend instead, set
`SIM_WEBHOOK_URL=http://host.docker.internal:3000/webhooks/inventory`.

## Status

- [x] Step 0/1: `inventory-client` (catalog → partitions, cursor paging,
      429/`Retry-After` + 5xx retry with jitter, 403 denied-skip, 404 → null)
- [x] `graph` (Neo4j upsert by ARN + version guard + 11 edge kinds; `npm run smoke:graph`)
- [x] `discovery` (34-partition fan-out, `scan_jobs`+`scan_partitions` rows,
      full-success-only delete rule, scheduler; `npm run smoke:discovery`)
- [x] `events` webhook (HMAC on raw bytes → 202 fast → BullMQ) + applier
      (inbox marked after apply, atomic version guard, hint-only refetch, soft-delete tombstones;
      `npm run smoke:events` needs redis+api+worker)
- [x] `findings` — 4 detectors behind registry (real AWS evaluation) + open/resolved
      diff → transactional outbox → relay → `finding.opened`/`finding.resolved` on queue + logging consumer
      (`npm run smoke:findings`); recompute runs after each scan + applied event
- [x] SUGGESTED alignment: `ingest/` per-service mappers, `common/` error shape +
      request timing, `health/` real readiness probes, `GraphRepo.ping()`,
      `.env` discovery from `backend/` or repo root
- [x] Compose wiring: `Dockerfile` (multi-stage, ships `dist` + `schema.sql`),
      `api` + `worker` + `redis` services, sim → composed api webhook default
      (verified live: build + boot scan + findings + event delivery)
- [x] `DESIGN.md` (queue guarantees, storage, reconcile, scale, ReadOnlyAccess review)

## Restart workflow (sim restart = clean state)

The sim restarts its history at version 1, and the backend deliberately has no
"history reset" heuristic: after restarting the sim, wipe the backend state.
From the repo root:

```bash
docker compose stop worker
docker compose restart inventory-sim
cd backend && npm run clean      # account model, scan/event/finding tables, outbox, queues
cd .. && docker compose start worker
```

(PowerShell: use `;` instead of `&&`.) Run this once after upgrading to a
build that changed schemas or storage (e.g. the tombstone move into Neo4j):
`clean` also runs the migrations, so a first deploy is safe.
