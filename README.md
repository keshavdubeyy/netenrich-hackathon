# SignalOps

Alert ingestion and incident backend for a monitoring platform that serves 500 customers.

> **Status: hackathon submission.** Implemented and tested: authenticated single + batch ingestion, durable job
> queue, workers with a reserved critical lane and per-customer fair scheduling, incident grouping, transactional
> notification outbox with a local receiver, crash recovery, acknowledge/resolve, admin read APIs and a live
> dashboard with a simulator. Measured once at full problem-statement scale on one laptop (see **Benchmark**).
> **Not done:** real pager/email/Slack channels, rate limiting, multi-machine deployment, Docker run.

## Results at a glance (one recorded run, single machine)

| Requirement | Result in the full-scale run | Status |
|---|---|---|
| 1. No alert is lost | 203,181 alerts acknowledged by the API; 203,181 stored, each with a job; 203,181 processed; **0 lost, 0 failed, 0 pending** | PASS |
| 2. On-call not flooded | 2,054 pages for 203,181 alerts (3,315 incidents); **0** incidents paged twice at the same severity; 10,018 duplicate deliveries stored 0 times | PASS |
| 3. Critical alerts within 30 s | 40,480 critical alerts; **0 over 30 s**; max coverage 649 ms (definition below) | PASS |
| 4. One customer's burst doesn't slow others | Other customers' critical page latency p95 **77 ms before** the burst, **68 ms during** it (max 649 ms) | PASS |

Full numbers: [docs/benchmarks/fullscale-mxa8ngx4.json](docs/benchmarks/fullscale-mxa8ngx4.json). These are local
measurements, not a production capacity claim.

## Problem

- 500 customers send about **500 alerts/minute** in normal operation.
- During a major incident, **200,000 alerts arrive within 5 minutes**.
- Requirements:
  1. No alert is lost.
  2. On-call engineers are not flooded with notifications.
  3. Critical alerts reach engineers within **30 seconds**.
  4. One customer's burst must not slow down everyone else.

## Scale calculations

| Quantity | Calculation | Result |
|---|---|---|
| Normal ingest | 500 / 60 s | **≈ 8.3 alerts/s** |
| Incident ingest (average) | 200,000 / 300 s | **≈ 667 alerts/s** (80× normal) |
| Incident ingest (design peak) | assume a 3× spike within the burst | **≈ 2,000 alerts/s** (an assumption, not a measurement) |
| Storage per alert | measured on the 500-row seed: alerts ≈ 1.5 KB + job ≈ 0.6 KB, indexes included | **≈ 2 KB** |
| Storage for one incident burst | 200,000 × 2 KB | **≈ 0.4 GB** |
| Worker throughput needed | 667 jobs/s ÷ per-job cost | e.g. if a job costs 5 ms of DB time (**unmeasured**), ≥ 4 workers just to keep pace |

The seed payloads average 600 bytes. Real customer payloads may be larger, so treat the storage figures as a lower bound.
No load test has been run yet, so this repository makes **no throughput or latency claims**. A load test is still to be done.

## Architecture

```
monitoring tools ──HTTPS──▶ API (Express)                      PostgreSQL 16 (system of record + queue)
  POST /v1/alerts           ├─ API key → tenant (HMAC, prefix lookup)
  POST /v1/alerts/batch     └─ ONE transaction: alerts + processing_jobs ──▶ alerts, processing_jobs
                                          202 only after COMMIT
workers (N processes)                                                         
  critical lane: priority-0 jobs only (reserved capacity)       ◀── claim: FOR UPDATE SKIP LOCKED on the
  general lane:  any job, critical first                            tenant row, lease the job (10 s)
  per job, ONE transaction: attach alert to the active incident ──▶ incidents, incident_events
     (unique active incident per tenant+fingerprint),                notification_outbox (dedupe_key)
     queue a page if the incident opened or escalated
  dispatcher: outbox → webhook (at-least-once) ──▶ local receiver ──▶ notification_receipts (timestamps)
  lease recovery every 2 s: crashed worker's jobs → pending
dashboard (public/index.html) ──▶ /v1/admin/* read APIs (admin token) ──▶ same database
```

Key decisions and trade-offs:
- **PostgreSQL as both store and queue.** The alert and its job are committed together, so an acknowledged alert can't be lost between two systems. Trade-off: one primary database is the throughput ceiling. It held 673 alerts/s (888/s peak processing) on a laptop; beyond that, partition `alerts` and add a log (Kafka/SQS) fed from an outbox.
- **Fairness at processing time, not rejection at ingest.** Everything is accepted; workers pick the customer with the most urgent pending job, then the one waiting longest, and no customer may hold more than `max_in_flight` (4, or 8 for enterprise) leased jobs. Trade-off: a single bursting customer is processed at most `max_in_flight` jobs at a time. That was enough in the run (its backlog peaked at 986 and drained 57 ms after the burst ended), but a heavier burst would queue inside that customer.
- **Reserved critical lane.** 2 of 8 loops per worker process only take critical jobs, so a warning/info backlog can't delay criticals.
- **Grouping by fingerprint** (`service + environment + alert_type`, region excluded) with a partial unique index: concurrent workers can't create duplicate incidents.
- **Paging rule:** one page when an actionable (critical/warning) incident opens, one more each time it escalates; `dedupe_key = incident:<id>:<severity>` makes repeats impossible. Info incidents don't page.
- **At-least-once everywhere, effectively-once results:** unique `(tenant, event_id)`, one job per alert, one `alert_attached` per (incident, alert), lease ownership checked before completing, receiver deduplicates by outbox id.

**How critical alerts grouped into an already-paged incident meet requirement 3.** Paging is per incident: the on-call engineer is paged once for "CloudGrid k8s-control-plane node_not_ready" and sees every later alert in that incident (its count and timeline). So each critical alert's *coverage time* is the time from its ingestion until a critical-level page for its incident was delivered, floored at 0 when the incident had already been paged at critical before the alert arrived. Requirement 3 passes when no critical alert's coverage exceeds 30 s and none waits unpaged for more than 30 s. In the run, 39,960 of CloudGrid's 40,000 critical alerts arrived after their incident had already been paged; the other 40 opened incidents and were paged in at most 131 ms. A resolved incident re-pages: the next alert opens a new incident.

## Benchmark (full problem-statement workload)

`npm run build && DATABASE_URL=<isolated db> npm run simulate:full` on a MacBook Air (Apple silicon), PostgreSQL 16.13 local, Node 25, everything on the same machine (the load generator competes for CPU). Everything goes through the HTTP API.

Workload: 60 s baseline of normal traffic (500 alerts/min across customers), then 300 s in which **CloudGrid sends 200,000 unique alerts** (batches of 50, paced to ~667/s) while normal traffic continues and quiet customers send a critical alert every 2 s (180 in total: 114 opened new incidents, 66 grouped into an incident already paged at critical); normal traffic adds its own ~10% critical alerts. 5% of CloudGrid batches were resent, and 1 in 10 quiet criticals was delivered twice. Worker process 2 of 2 was SIGKILLed at the burst midpoint and restarted 10 s later. Workers: 2 processes × (2 critical + 6 general loops + 1 dispatcher).

| Metric | Measured |
|---|---|
| Ingest rate, burst | avg **673/s**, max 1,165/s in one second (batches arrive in clumps) |
| Processing rate, burst | avg **673/s**, max **888/s** |
| Backlog drained after burst end | **57 ms** |
| Max queue depth | 987 pending (986 CloudGrid); 29 critical; outbox max 2 |
| Accepted / processed / pending / failed / lost | 203,181 / 203,181 / 0 / 0 / **0** |
| Duplicates | 10,000 batch + 18 single duplicate deliveries → 0 extra rows |
| Exactly once | 203,181 `alert_attached` events for 203,181 distinct alerts |
| Grouping | CloudGrid: 200,000 alerts → **200 incidents** (200 fingerprints); 3,315 incidents overall |
| Notifications | 2,054 queued, 2,054 delivered, 0 dead, 0 redeliveries, 0 repeated per incident+severity |
| Worker kill | 1 job was leased by the killed worker; recovered and completed once |

Critical page delivery latency (alert ingest → receiver timestamp), milliseconds:

| Customers | Phase | Pages | p50 | p95 | p99 | max | > 30 s |
|---|---|---|---|---|---|---|---|
| CloudGrid (bursting) | burst | 40 | 102 | 131 | 131 | 131 | 0 |
| Others (quiet) | before burst | 79 | 38 | 77 | 88 | 102 | 0 |
| Others (quiet) | during burst | 335 | 31 | 68 | 94 | 649 | 0 |

Warning pages: CloudGrid p50 1,414 ms / max 1,477 ms (its first 100 incidents opened while its backlog was building); others p95 75 ms / max 893 ms.
Processing (ingest → job completed) for CloudGrid during its own burst: critical p99 225 ms / max 1.1 s; info p99 3.0 s / max 13.8 s.

Not exercised at this scale: incident escalation (the generator gave each CloudGrid fingerprint one fixed severity; escalation is covered by integration tests). The 30-second result holds for this run and this machine only; no claim is made for other hardware, larger bursts or multi-node deployments.

## Assumptions

- Each alert has a customer-supplied `event_id`. Retries reuse it, which makes ingestion idempotent.
- Tenant identity comes from the API key and never from the request body.
- "Not lost" means: once the API returns `2xx`, the alert and its processing job are committed in PostgreSQL.
- Grouping key (fingerprint) = `service + environment + alert_type`. Region is excluded, so a multi-region outage becomes one incident.
- Severity levels are `critical`, `warning` and `info`. Only critical alerts are expected to page someone immediately (Phase 3).
- The per-tenant `ingest_rate_per_minute` column holds **placeholder** values and is **not enforced** in Phase 2: ingestion accepts everything and fairness is applied at processing time, because rejecting alerts conflicts with "no alert lost". Whether to add an abuse ceiling is still open. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- Accepted alerts and tenants are never deleted in normal operation (enforced by database triggers). See "Data retention and deletion" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

Requirements: Node.js ≥ 22 and PostgreSQL ≥ 13 (developed and tested on Node 25.9 and PostgreSQL 16.13).

### Option A: Docker (PostgreSQL in a container)

```bash
cp .env.example .env              # then replace every CHANGE_ME (use: openssl rand -hex 32)
docker compose up -d postgres     # also creates the <db>_test database on first start
npm install
npm run db:setup                  # migrate + seed
npm run dev                       # API on http://localhost:3000
npm run worker                    # processing worker, in a second terminal
```

> `docker-compose.yml` is provided but **has not been run**. Docker was not installed on the development machine (see Limitations).

### Option B: Existing local PostgreSQL (this is how Phases 1 and 2 were actually verified)

```bash
# Create a dedicated, non-superuser role and the two databases
psql -d postgres -c "CREATE ROLE signalops LOGIN PASSWORD '<strong-password>';"
psql -d postgres -c "CREATE DATABASE signalops OWNER signalops;"
psql -d postgres -c "CREATE DATABASE signalops_test OWNER signalops;"

cp .env.example .env    # set DATABASE_URL / TEST_DATABASE_URL with that password, and API_KEY_PEPPER
npm install
npm run db:setup
npm run dev        # API
npm run worker     # processing worker, in a second terminal
```

### Run the demo (dashboard + simulator)

```bash
npm run build
# three terminals, all with the same DATABASE_URL (use a separate migrated + seeded demo database)
ENABLE_SIMULATOR=1 PORT=3100 npm start   # API + dashboard on http://127.0.0.1:3100 (localhost only by default)
npm run receiver                         # local notification receiver on 127.0.0.1:4100
npm run start:worker                     # workers + dispatcher
```
Open http://127.0.0.1:3100 and paste `ADMIN_API_TOKEN` from `.env` (kept in that browser tab only). Tabs:
**Overview** (requirement status, live metrics, queue chart, latency), **Incidents** (prioritised inbox, grouped
alerts, timeline, pages, acknowledge/resolve), **Customers** (volume, backlog, latency per customer),
**Simulator** (normal traffic, alert storm, critical alert, duplicate delivery, worker crash) and
**Requirements & benchmark** (live pass/fail with definitions, the recorded full-scale run, before/after).
Set `HOST=0.0.0.0` only if you deliberately want to expose the API beyond this machine.

Scripted runs: `npm run simulate` (quick 20k burst) and `npm run simulate:full` (the benchmark above).
For normal running instead of the simulation: `npm run receiver` and `npm run worker` alongside the API.
Batch ingestion: `POST /v1/alerts/batch` with `{"alerts":[...]}` (1–500 alerts, all-or-nothing, per-item `accepted`/`duplicate`).

### Commands

| Command | What it does |
|---|---|
| `npm run migrate` | Applies pending SQL migrations (forward-only, checksummed, advisory-locked) |
| `npm run seed` | Inserts deterministic seed data; safe to rerun |
| `npm run seed -- --rotate-keys` | Revokes the seeded demo API keys and issues new ones |
| `npm run dev` | Starts the API with reload on change (tsx) |
| `npm run worker` | Starts the processing worker (`WORKER_CONCURRENCY`, default 4 loops per process) |
| `npm run build && npm start` | Compiles `src/` to `dist/` (tests are excluded via `tsconfig.build.json`) and runs the compiled server |
| `npm run start:worker` | Runs the compiled worker |
| `npm run typecheck` | `tsc --noEmit` over `src/` **and** `tests/` |
| `npm test` | Runs all tests against `TEST_DATABASE_URL`. **Drops and recreates its schema**, and refuses to run unless the DB name ends in `_test` |

### Endpoints

| Endpoint | Purpose | Healthy | Unhealthy |
|---|---|---|---|
| `GET /health` | Liveness: the process is up. Does not check the DB. | `200 {"status":"ok"}` | (no response) |
| `GET /ready` | Readiness: the DB answers `SELECT 1` within 2 s | `200 {"status":"ready",...}` | `503 {"status":"not_ready",...}` |

### Ingestion: `POST /v1/alerts`

```bash
curl -X POST http://localhost:3000/v1/alerts \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{"event_id":"evt-123","severity":"critical","service":"payments-api","environment":"production",
       "region":"eu-west-1","alert_type":"error_rate_spike","title":"payments-api error rate above 5%",
       "occurred_at":"2026-12-05T09:00:00Z"}'
```

- Required fields: `event_id` (1–200 chars), `severity` (`critical`/`warning`/`info`), `service`, `environment`, `alert_type`, `title`, `occurred_at` (ISO 8601). `region` is optional. Any extra fields are kept.
- The whole body is stored verbatim as the alert payload. `event_id` is read from the payload, and a database CHECK rejects any row where `payload.event_id` differs from the stored `event_id`.
- The tenant comes from the API key only. A `tenant_id` in the body is ignored (kept as payload).

| Response | Meaning |
|---|---|
| `202 {"status":"accepted","alert_id":...}` | Alert and processing job committed in one transaction |
| `200 {"status":"duplicate","alert_id":...}` | Same `(tenant, event_id)` already stored; nothing new was written (retries are safe) |
| `401` | Missing or invalid API key |
| `422 {"error":"validation_failed","details":[...]}` | Invalid fields; nothing stored |
| `400` | Malformed JSON |

### Processing worker

Each worker loop claims one job at a time: the tenant with the most urgent pending job goes first (critical before warning before info), ties go to the tenant that has waited longest, and a tenant never holds more than its `max_in_flight` jobs (4, or 8 for enterprise). The worker attaches the alert to the tenant's active incident for its fingerprint, or opens one, and raises the incident severity if the new alert is more severe. Failed jobs retry with exponential backoff (up to 5 attempts, then `dead`; the alert is kept). Jobs whose worker dies are returned to the queue when their 30 s lease expires.

### Demo API keys

The seed issues one random API key per tenant. Only an HMAC-SHA256 hash is stored in the database.
The plaintext keys are written once to `.local/demo-api-keys.<database>.json` (for example `.local/demo-api-keys.signalops.json`), which is gitignored and mode `0600`.
There is one file per database, so seeding a test or scratch database cannot overwrite the development keys. The test suite writes no key file at all.
If the file is lost, run `npm run seed -- --rotate-keys`.
Keys are random on purpose: a deterministic key could be recreated by anyone who reads the source.

## Seed data

- **500 fictional tenants.** Five prominent demo customers: NovaBank (banking), SwiftCart (e-commerce), MediCore (healthcare), CloudGrid (infrastructure) and TransLink (logistics). The other 495 are generated from word lists across 10 industries.
- **500 alerts** across a 6-hour window (2026-11-30 08:00–14:00 UTC). They cover 13 alert types, 3 environments and 8 regions.
  - Severity split: 140 critical, 266 warning, 94 info.
  - Production: 385; staging: 79; development: 36.
  - 8 scheduled recurring failure signatures. Because random background alerts can share a fingerprint, the stored totals are slightly higher than the scheduled counts. For example, NovaBank `card-authorization` `error_rate_spike` is scheduled 18 times, and 19 alerts in the database carry that fingerprint.
  - The 500 alerts fall into 395 distinct (tenant, fingerprint) groups, so a full worker run opens 395 incidents.
- **500 pending processing jobs**, one per alert, inserted in the same transaction. Job priority comes from severity (enforced by a database trigger).
- **500 tenant scheduling rows**, created automatically by a trigger when each tenant is inserted (so the seed's own `schedulingRowsInserted` count is 0).
- Determinism: a seeded PRNG (mulberry32) and content-derived UUIDs. The same code always produces the same tenants, alerts and IDs. API keys are the one exception, by design.

## Repository layout

```
src/
  app.ts               Express app factory (dependencies injected, so tests can supply their own pool)
  index.ts             Server entry point + graceful shutdown
  config.ts            Environment loading and validation (fails fast)
  db/                  pg pool, transaction helper, migration runner, migrations/*.sql (001 initial, 002 integrity hardening)
  routes/              HTTP routes (health.ts, alerts.ts)
  services/            Domain logic: ingestion, api keys, alert model/fingerprint, health checks
  middleware/          API-key auth (used by POST /v1/alerts), 404 and error handler
  workers/             processor.ts (claim, group, complete, retry, lease recovery), run.ts (worker process)
  seed/                catalog.ts (vocabulary), generate.ts (pure generator), seed.ts (idempotent writer)
tests/                 node:test suites: health, schema, integrity (migration 002), seed, ingest, worker
docs/                  ARCHITECTURE.md, AI_USAGE.md
docker-compose.yml     PostgreSQL 16 for local development
```

## Known limitations

- **One run, one machine.** The benchmark is a single recorded run on a laptop with the load generator on the same host. No repeated runs, no confidence intervals, no multi-node test.
- **Throughput ceiling unknown.** Processing peaked at 888/s. A burst much faster than ~667/s sustained, or slower hardware, would build a backlog; per-customer caps would then delay the bursting customer's own non-critical alerts (by design), and its critical alerts would rely on the critical lane.
- **Worker crash test was light**: the kill caught 1 leased job. Recovery of many leased jobs is covered by the dashboard simulator and integration tests, not the benchmark.
- **Notifications** go to a local webhook receiver only; no real pager/email/Slack, no per-customer channel configuration, no escalation policies. Failed notifications are retained (`dead`) but have no requeue endpoint (failed jobs do: `POST /v1/admin/jobs/retry-dead`).
- **Dashboard simulator** injects through the ingestion service in-process (same validation and transaction, no HTTP API-key step). The benchmark uses real HTTP.
- **Security:** the admin API uses one shared token (no users, roles or audit log). The app connects as the table owner; production should use a non-owner role without DELETE on `alerts`/`tenants`. No rate limiting.
- Docker is not installed on the development machine, so `docker-compose.yml` has not been run.
- The directory is not yet a git repository.
