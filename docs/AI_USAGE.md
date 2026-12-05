# AI usage log

This file records how AI was actually used. It does not claim review that has not happened.

## Phase 1: backend foundation

**Tool:** Claude Code (Anthropic, model Claude Opus 5.5), running as an agent in the project directory.
**Input:** The team's Phase 1 prompt (problem statement, principles and a 10-item task list).

### What the AI did

- Inspected the environment: empty directory; Node 25.9.0, npm 11.12.1, Homebrew PostgreSQL 16.13 running; Docker **not** installed.
- Created a dedicated PostgreSQL role `signalops` (not a superuser) and the `signalops` and `signalops_test` databases. Generated random secrets into a local `.env`, which is gitignored.
- Wrote all source code, the SQL migration, seed generator, tests, Docker Compose file and these docs.
- Ran the commands and reported the real output:
  - `npm run typecheck`: passed.
  - `npm run migrate`: applied `001_initial_schema.sql`. A rerun applied 0.
  - `npm run seed`: 500 tenants, 500 alerts, 500 jobs, 500 scheduling rows and 500 API keys. A rerun inserted 0 of each.
  - `npm test`: 27 tests in 3 suites, 27 passed, 0 failed.
  - `npm run build` + `node dist/src/index.js`: `/health` → 200, `/ready` → 200, clean shutdown on SIGTERM.
- Self-corrections during the session:
  - Fixed a TypeScript `nodenext` error caused by dynamic `import()`.
  - Changed integer-unit metrics (nodes, replicas) to round to whole numbers, then reset and reseeded the dev database.
- The scale figures in the README come from arithmetic on the problem statement. Storage per alert was **measured** with `pg_total_relation_size` on the seeded 500 rows. No throughput or latency figures were produced, because no load test was run.

### What was not done by the AI

- `docker-compose.yml` was not executed, because Docker is unavailable on this machine.

### Human verification

*To be completed by the team. Do not tick an item unless a person actually did it.*

- [ ] Read `src/db/migrations/001_initial_schema.sql` and agree with each constraint
- [ ] Ran `npm run db:setup` and `npm test` on their own machine
- [ ] Ran `docker compose up -d postgres` on a machine with Docker
- [ ] Reviewed the fingerprint definition (`src/services/alertModel.ts`)
- [ ] Reviewed the API key scheme (`src/services/apiKeys.ts`)
- [ ] Confirmed `.env` and `.local/` are not committed

Reviewer / date / notes:

## Independent review of Phase 1, then Phase 2 (same AI tool, separate session)

**Review findings (verified by running commands, not by reading code alone):** all 14 Phase 1 checks passed, and the README Option B setup worked from scratch. Docker path not run (Docker not installed). Non-blocking flaws found and then fixed:

| Finding | Fix | Regression test |
|---|---|---|
| Seeding any database overwrote the single `.local/demo-api-keys.json` (it clobbered the dev keys during review; restored from backup) | One file per database: `.local/demo-api-keys.<db>.json` | `tests/seed.test.ts` "demo credential files" |
| Alerts and tenants could be deleted (immutability covered only UPDATE) | Migration 002: DELETE/TRUNCATE triggers with transaction-scoped admin opt-in; policy in ARCHITECTURE.md | `tests/integrity.test.ts` |
| Job priority not tied to alert severity in the DB | Migration 002: trigger on insert/update | `tests/integrity.test.ts` |
| `payload.event_id` could differ from `event_id` | Migration 002 CHECK; ingestion takes event_id from the payload | `tests/integrity.test.ts`, `tests/ingest.test.ts` |
| Tests compiled into `dist/` | `tsconfig.build.json` (src only) | `tests/integrity.test.ts` "build configuration" |
| README said 18 NovaBank occurrences; DB has 19 (random alert with the same fingerprint) | README corrected | n/a |

**Phase 2 built by the AI:** single and batch ingestion, worker (critical lane, tenant round-robin, per-tenant cap, leases, retries, dead-job retention and requeue), incident grouping, notification outbox + dispatcher + local receiver (migration 003), admin read APIs, live dashboard (`public/index.html`), burst simulation (`src/sim/burst.ts`).

**Bugs the AI introduced and then caught by running things:** dispatcher `FOR UPDATE` deadlocked with the receiver's foreign key (fixed with `FOR NO KEY UPDATE`); the simulation's receiver port 4190 is blocked by `fetch` (moved to 4100); concurrent queries on one pg client (made sequential); all-time latency polluted by seed data's synthetic timestamps (default window now last hour); 30 s lease could strand a critical job past 30 s after a crash (lease now 10 s, recovery every 2 s).

**Measured, local only (MacBook, one PostgreSQL 16, one worker process with 2 critical + 6 general loops):** see the final report; no production throughput or latency claim is made. Human verification of all of the above is still outstanding.

## Full-scale validation and submission polish (same AI tool)

- **Full-scale run** (`src/sim/fullscale.ts`, result `docs/benchmarks/fullscale-mxa8ngx4.json`): 200,000 CloudGrid alerts over 300 s through the HTTP API plus normal traffic, quiet-customer criticals, duplicates and a SIGKILLed worker. All four requirements passed in that run; numbers in the README are copied from the JSON, nothing extrapolated.
- **Honest gaps the AI reported rather than hid:** the worker kill caught only 1 leased job; the load generator gave each CloudGrid fingerprint a single fixed severity, so escalation was not exercised at scale; one machine, one run.
- **Definition added:** requirement 3 is evaluated per critical alert as "time until a critical page for its incident was delivered, floored at 0 if already paged". 39,960 of CloudGrid's 40,000 critical alerts were covered by an earlier page for the same incident.
- **Changes:** acknowledge/resolve, incident detail, per-customer and requirement endpoints, in-process simulator (off unless `ENABLE_SIMULATOR=1`), dashboard rewrite (all untrusted text via `textContent`, strict CSP, token only in sessionStorage), API binds to 127.0.0.1 by default, job error history kept after completion so crash recoveries are countable.
- **Process notes:** the test suite was not run while the benchmark was running, to avoid contaminating its measurements; processes were stopped by verified PID, not by pattern. The AI initialised a local git repository to verify that `.env`, `.local/` (API keys), `dist/` and `node_modules/` are ignored and that no secret value appears in tracked files; nothing was committed.
