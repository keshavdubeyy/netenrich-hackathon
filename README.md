# SignalOps

Alert ingestion and incident backend for a monitoring platform that serves 500 customers.

> **Status: Phase 1, backend foundation.** This phase covers the schema, invariants, seed data, health/readiness and tests.
> It does **not** include alert ingestion, processing workers, incident grouping logic or notifications yet.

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
No load test has been run yet, so this repository makes **no throughput or latency claims**. Phase 2+ will measure them.

## Assumptions

- Each alert has a customer-supplied `event_id`. Retries reuse it, which makes ingestion idempotent.
- Tenant identity comes from the API key and never from the request body.
- "Not lost" means: once the API returns `2xx`, the alert and its processing job are committed in PostgreSQL.
- Grouping key (fingerprint) = `service + environment + alert_type`. Region is excluded, so a multi-region outage becomes one incident.
- Severity levels are `critical`, `warning` and `info`. Only critical alerts are expected to page someone immediately (Phase 3).
- The per-tenant `ingest_rate_per_minute` column holds **placeholder** values. Phase 2 will decide whether it is a hard 429 limit or only an abuse ceiling, because rejecting alerts conflicts with "no alert lost". See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

Requirements: Node.js ≥ 22 and PostgreSQL ≥ 13 (developed and tested on Node 25.9 and PostgreSQL 16.13).

### Option A: Docker (PostgreSQL in a container)

```bash
cp .env.example .env              # then replace every CHANGE_ME (use: openssl rand -hex 32)
docker compose up -d postgres     # also creates the <db>_test database on first start
npm install
npm run db:setup                  # migrate + seed
npm run dev                       # http://localhost:3000
```

> `docker-compose.yml` is provided but **has not been run**. Docker was not installed on the development machine (see Limitations).

### Option B: Existing local PostgreSQL (this is how Phase 1 was actually verified)

```bash
# Create a dedicated, non-superuser role and the two databases
psql -d postgres -c "CREATE ROLE signalops LOGIN PASSWORD '<strong-password>';"
psql -d postgres -c "CREATE DATABASE signalops OWNER signalops;"
psql -d postgres -c "CREATE DATABASE signalops_test OWNER signalops;"

cp .env.example .env    # set DATABASE_URL / TEST_DATABASE_URL with that password, and API_KEY_PEPPER
npm install
npm run db:setup
npm run dev
```

### Commands

| Command | What it does |
|---|---|
| `npm run migrate` | Applies pending SQL migrations (forward-only, checksummed, advisory-locked) |
| `npm run seed` | Inserts deterministic seed data; safe to rerun |
| `npm run seed -- --rotate-keys` | Revokes the seeded demo API keys and issues new ones |
| `npm run dev` | Starts the API with reload on change (tsx) |
| `npm run build && npm start` | Compiles to `dist/` and runs the compiled server |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Runs all tests against `TEST_DATABASE_URL`. **Drops and recreates its schema**, and refuses to run unless the DB name ends in `_test` |

### Endpoints

| Endpoint | Purpose | Healthy | Unhealthy |
|---|---|---|---|
| `GET /health` | Liveness: the process is up. Does not check the DB. | `200 {"status":"ok"}` | (no response) |
| `GET /ready` | Readiness: the DB answers `SELECT 1` within 2 s | `200 {"status":"ready",...}` | `503 {"status":"not_ready",...}` |

### Demo API keys

The seed issues one random API key per tenant. Only an HMAC-SHA256 hash is stored in the database.
The plaintext keys are written once to `.local/demo-api-keys.json`, which is gitignored and mode `0600`.
If that file is lost, run `npm run seed -- --rotate-keys`.
Keys are random on purpose: a deterministic key could be recreated by anyone who reads the source.

## Seed data

- **500 fictional tenants.** Five prominent demo customers: NovaBank (banking), SwiftCart (e-commerce), MediCore (healthcare), CloudGrid (infrastructure) and TransLink (logistics). The other 495 are generated from word lists across 10 industries.
- **500 alerts** across a 6-hour window (2026-11-30 08:00–14:00 UTC). They cover 13 alert types, 3 environments and 8 regions.
  - Severity split: 140 critical, 266 warning, 94 info.
  - Production: 385; staging: 79; development: 36.
  - 8 recurring failure signatures (for example, NovaBank `card-authorization` error-rate spikes, 18 occurrences).
- **500 pending processing jobs**, one per alert, inserted in the same transaction. Job priority comes from severity.
- Determinism: a seeded PRNG (mulberry32) and content-derived UUIDs. The same code always produces the same tenants, alerts and IDs. API keys are the one exception, by design.

## Repository layout

```
src/
  app.ts               Express app factory (dependencies injected, so tests can supply their own pool)
  index.ts             Server entry point + graceful shutdown
  config.ts            Environment loading and validation (fails fast)
  db/                  pg pool, transaction helper, migration runner, migrations/*.sql
  routes/              HTTP routes (health.ts)
  services/            Domain logic: api keys, alert model/fingerprint, health checks
  middleware/          API-key auth (not mounted yet), 404 and error handler
  workers/             Empty until Phase 2 (see workers/README.md)
  seed/                catalog.ts (vocabulary), generate.ts (pure generator), seed.ts (idempotent writer)
tests/                 node:test suites: health, schema invariants, seed
docs/                  ARCHITECTURE.md, AI_USAGE.md
docker-compose.yml     PostgreSQL 16 for local development
```

## Limitations (Phase 1)

- Docker is not installed on the development machine, so `docker-compose.yml` has not been run. Everything was verified against a local Homebrew PostgreSQL 16.13.
- No ingestion endpoint, worker, incident grouping or notification delivery yet.
- No load testing yet, so there are no performance numbers.
- The directory is not yet a git repository.
