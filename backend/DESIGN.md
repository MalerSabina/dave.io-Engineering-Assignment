# Design note

Backend: TypeScript + Fastify (plain modules, no DI framework), BullMQ + Redis,
Postgres (system of record), Neo4j (account model). Module layout follows
`backend/SUGGESTED.md`; where we deviate (Fastify over NestJS, ingest living in
`graph/edges.ts` + `ingest/` mappers) the reason is below. Everything claimed
here is covered by unit tests plus live smoke scripts (`backend/scripts/`).

## System diagram

```mermaid
flowchart LR
    SIM["inventory-sim<br/>(simulated AWS account)<br/>:4000"]

    subgraph BE["backend (same image, two processes)"]
        API["api<br/>Fastify :3000<br/>/webhooks/inventory (HMAC verify → 202)<br/>/healthz /readyz /metrics"]
        subgraph WK["worker"]
            SCHED["scheduler<br/>boot scan + 15 min rescan"]
            SCAN["discovery.runScan<br/>34 partitions, concurrency-capped<br/>delete only if scan complete"]
            EVW["events.applyEvent<br/>inbox dedup · atomic version guard<br/>soft-delete tombstones · hint refetch"]
            FIND["findings.recompute<br/>detector registry (4 kinds)<br/>in-memory snapshot · diff vs open"]
            RELAY["outbox relay<br/>(every recompute + 5 s)"]
            LOG["finding consumer<br/>(logs opened / resolved)"]
        end
    end

    REDIS[("Redis<br/>BullMQ queues:<br/>inventory-events<br/>finding-events")]
    PG[("Postgres<br/>scan_jobs · scan_partitions<br/>processed_events<br/>findings · finding_outbox")]
    NEO[("Neo4j<br/>account model:<br/>:Resource nodes + relationships")]

    SIM -- "1. webhook events (signed)" --> API
    API -- "2. enqueue (jobId = eventId)" --> REDIS
    REDIS -- "3. consume" --> EVW
    SCHED --> SCAN
    SCAN -- "list pages / 429 · 5xx retry · 403 skip" --> SIM
    EVW -- "refetch on hint-only events" --> SIM
    SCAN -- "upsert (version-guarded)" --> NEO
    EVW -- "upsert / delete" --> NEO
    SCAN -- "scan state" --> PG
    EVW -- "inbox (marked after apply)" --> PG
    SCAN --> FIND
    EVW --> FIND
    FIND -- "snapshot: nodes + edges" --> NEO
    FIND -- "open/resolve state + outbox rows (one tx)" --> PG
    PG -- "unsent outbox rows" --> RELAY
    RELAY -- "finding.opened / finding.resolved" --> REDIS
    REDIS --> LOG
    API -. "queue depth, readiness probes" .-> REDIS
    API -. "readiness, metrics" .-> PG
    API -. "readiness" .-> NEO
```

**Flow.** *Events:* sim → `api` (verify signature, 202 immediately) → Redis
queue → `worker` applies the event to Neo4j (idempotent, version-guarded) →
findings recomputed. *Scans:* the worker's scheduler walks every catalog
partition of the sim, upserts into the same Neo4j model through the same
upsert path, records per-partition status in Postgres, and only deletes
unseen resources when every partition succeeded. *Findings:* after every scan
or applied event, each detector reads the model, the result is diffed against
open findings in Postgres, and only transitions are written to an outbox in
the same transaction; a relay publishes them as `finding.opened` /
`finding.resolved` on a queue, where a logging consumer reads them.

## 1. Queue and delivery guarantees

BullMQ on Redis. The webhook receiver (`api`) verifies the HMAC, returns 202,
and enqueues — no DB/graph work in the request path, so the sim's 2-second
budget (then 1, 2, 4, 8, 16 s retries, then dropped) is never at risk.

We rely on **at-least-once delivery plus idempotent consumers**, never on
exactly-once:

- `jobId = eventId` — BullMQ drops re-queues of the same in-flight job.
- `processed_events(event_id PK)` inbox — checked first, **marked only after a
  successful apply**, so a failed apply is retried for real instead of turning
  into a `duplicate` and losing the event.
- `version` guard — evaluated **inside the Neo4j write transaction** (node lock,
  read, write): concurrent event workers and scans cannot interleave between
  guard and write. An event at or below the stored version is `stale`.
- Tombstones are soft-deleted Neo4j nodes (`deleted=true`, version kept) — so
  the tombstone is atomic with the delete and a late write at-or-below it is
  `stale`.
- Finding events use a **transactional outbox**: the open/resolve state and the
  event row commit together in Postgres; a relay enqueues them with
  `jobId = finding-<id>` (at-least-once; the jobId dedups resends while BullMQ
  retains the job). Rows left by a crash are drained at worker boot. A
  stalled-job rerun is covered by the recompute at boot scan.
- Attempts: 10 with exponential backoff (~8.5 min, rides out a short Postgres
  outage). Exhausted jobs stay in the failed set (the poor-man's DLQ —
  inspectable, retryable; a dashboard is next-week work).
- A failed findings recompute is marked owed and retried every 5 s until it
  succeeds (the full recompute, never a replay of stale results).

Honest caveat: Redis persistence is AOF (`--appendonly yes` in compose), but a
Redis loss still drops queued-but-unprocessed jobs. Acceptable here because a
rescan converges the model and events are hints, not the source of truth —
the sim API is.

## 2. Storage model and why it fits

Two stores, split by query shape:

- **Postgres — the system of record.** `scan_jobs` + `scan_partitions` (what ran,
  what was readable), `processed_events` (delivery
  bookkeeping), `findings` (open/resolved state) + `finding_outbox`. All transactional, all
  point-queryable. This is the data reviewers audit.
- **Neo4j — the account model.** One `(:Resource {arn})` node per resource with
  `version`/`lastSeen`/`deleted`/raw attributes, edges derived from the IDs inside
  attributes (`IN_SUBNET`, `USES_ROLE`, `ATTACHED_TO`, …). Findings are path
  questions ("what uses this role?", "is this subnet public via explicit or
  main route table?") — edges make them natural to model. Detectors run on an
  in-memory snapshot of the live nodes and edges (two reads per recompute, no
  N+1 queries); Cypher-side detectors are the scale path (§4). Scans and events share one upsert path, so the model converges
  no matter which writer touched a node last.

Why not one store? Postgres can't traverse cheaply; Neo4j can't do the
transactional bookkeeping (inbox, finding diffs, outbox) as honestly. The split
follows the access pattern, not the entity.

## 3. How scans and events reconcile

- **Duplicates** — inbox check + `jobId`; duplicates are logged, never applied.
- **Ordering** — the guard runs in the write transaction. Equal-version rule:
  *events* at the stored version are `stale` (redelivery); *scans* at the stored
  version refresh `lastSeen` and rebuild edges, or resurrect a tombstone they
  see live. Delete events carry their version too (the sim bumps the version on deletion): a delete at or below a live node's version, or an older delete against a
  newer node is `stale`. There is **no history-reset heuristic**: a sim restart
  means clean state (`npm run clean`, see README "Restart workflow").
- **Deletions** — three triggers: explicit delete event, scan-reconcile (below),
  and single-get 404 on refetch. All soft-delete (tombstone keeps the version),
  so a late write at-or-below it is ignored. Scan-reconcile lists, locks and
  deletes in one transaction and re-checks the cutoff under the locks, so a
  node an event refreshed in between survives. Known window: a refetch-404
  tombstone at the hint's version can be resurrected by a scan row read just
  before; the real delete event or the next complete scan fixes it.
- **Partial scans** — each scan fans out 34 partitions (10 regional × 3 regions
  + 4 global, straight from `GET /v1/catalog`, never hardcoded). Every
  partition lands a `ok | denied | failed` row; the job is `complete` only if
  **all** succeeded. Deletions run only on complete scans with a non-empty
  result set — a 403 slice (observed moving between runs: `ec2:volume`, then
  `ec2:address` in `us-east-1`) can never look like mass deletion. The denied
  slice is handled dynamically by status code, never by name.

## 4. What breaks first at 100× scale, and what we'd do

1. **Upsert round-trips.** Today: lock + read + write per resource in one
   transaction (several Bolt round-trips × 2k resources — fine locally). At
   200k resources this dominates. Fix: batch upserts (`UNWIND`) with a
   conditional `SET`, parallelize per partition. Detectors would also move
   Cypher-side instead of loading the whole snapshot.
2. **Full finding recompute per event.** Fine at sim-event rates; at real
   CloudTrail volume it isn't. Fix: targeted recompute — only detectors whose
   input types intersect the changed resource, plus debounced scan-end
   recompute.
3. **Single worker, single queue.** Fix: partition scan jobs by region, scale
   event workers horizontally (inbox + the in-transaction version guard already make them
   safe to parallelize).
4. **Scan duration vs event lag.** A full scan takes minutes; version guards keep
   it correct, but `lastSeen`-based deletion needs the scan-start cutoff to
   stay meaningful — at scale, switch deletion detection to per-partition
   cursors/checkpoints rather than one global cutoff.

Nothing above changes the contracts (version guards, soft-delete tombstones,
complete flag) — only the throughput behind them.

## 5. `infra/readonly-role.yaml`: is ReadOnlyAccess really read-only?

Mostly, but the name overpromises in two directions, and we'd change the shape:

- **Too broad, not too narrow.** AWS-managed `ReadOnlyAccess` is ~1000 read
  actions across every service — far more than inventory needs (we call
  describe/list/get on ~6 services). A leaked dave.io credential gets
  account-wide reconnaissance it never needed. And "read-only" still includes
  sensitive metadata reads (e.g. IAM policy documents, bucket policies) — fine
  for our use, but it should be a conscious grant, not a side effect.
- **Trust policy is looser than it looks.** `Principal: <account>:root` plus
  `ExternalId` means *any* principal in the dave.io account that learns the
  ExternalId can assume the role. Pin the trust to the exact platform role ARN
  instead of the account root.
- **ExternalId handling.** `NoEcho` is right, but the template tells customers
  to find the value "in your onboarding email" — email is the weakest link of
  the whole design. Generate per-customer, deliver out-of-band, document
  rotation.
- **Missing guardrails.** No MFA condition, no source condition, session 3600 s
  is fine but could be shorter for a read-only crawler; no mention of
  CloudTrail alarming on role use.

What we'd ship instead: a customer-managed policy with only the describe/list/
get actions the scanners actually call (derivable from `inventory-client` +
detectors — no S3 object reads, no secrets, no KMS decrypt), trust pinned to
the platform role ARN + ExternalId, and the above documented. Least privilege
also bounds the blast radius the assignment's threat model cares about.

## 6. What adding to the system takes

- **New finding kind:** one detector file in `src/modules/findings/`
  (implement `detect(ctx)`), one line in `DETECTORS`, one unit test over a `SnapshotGraph`
  built from plain nodes + edges. Nothing else changes — recompute, diff, queue events, logging, and the
  worker wiring are kind-agnostic.
- **New resource type:** nothing, if it carries no references — the catalog
  drives partitions automatically and the node is stored. If it references
  other resources: one case in its service mapper under `src/modules/ingest/`
  (new service = one file + one registry line). Findings that need new
  traversals use the existing `byType/node/byId/outgoing/incoming` reads.

## 7. Next week

1. **Metrics — done (Option A)**. `GET /metrics` serves Prometheus exposition:
   per-process counters (HTTP requests by route/status, webhook intake by
   outcome) plus gauges refreshed live from shared state on every scrape —
   BullMQ job counts per queue/state (worker activity visible with zero
   worker-side instrumentation), open findings per kind, last scan
   completeness/size/timestamp. Scrape-optional; nothing breaks unsubscribed.
   Deferred (concrete plan): OpenTelemetry tracing (api → queue → worker →
   Neo4j spans, context propagated via BullMQ job data), OTEL collector +
   Jaeger for viewing, Prometheus + Grafana dashboards. Deferred because two
   processes with log-first review don't justify three more containers yet.
2. **DLQ workflow** — alerting + one-click retry UI for exhausted event jobs
   instead of raw BullMQ inspection.
3. **Targeted finding recompute** (see §4.2) once event volume justifies it.
4. **Real AWS adapter** — swap `inventory-client` for paginated AWS SDK calls
   behind the same `PartitionLister` interface (the seam already exists and is
   unit-tested with fakes); scope the IAM policy per §5 first.
5. **Sim-timeline harness** — scripted `restart + expect N events + expect M
   findings` end-to-end test, so reviewers can watch the whole loop instead of
   trusting unit tests.

## What this brief got right / could ask better

- Right: unreliable-by-design sim (429s, 5xx, moving 403 slice, duplicates,
  out-of-order, dropped events) — it forced every mechanism in §3 to be real.
  The "smaller honest submission beats bigger half-working one" line set the
  right scope pressure.
- Could be better: the timeline behavior (changes stop after ~10 min; restart
  resets versions to 1) is load-bearing for testing events end-to-end but lives
  only in the sim README's last paragraph — worth one line in the main brief.
  Also, `backend/SUGGESTED.md`'s `ingest/` ("per-type scanners") vs the
  `graph/` ownership split is ambiguous about who maps types to relationships;
  we put per-service mappers in `ingest/` feeding `graph/edges.ts` and would
  have liked that spelled out.
