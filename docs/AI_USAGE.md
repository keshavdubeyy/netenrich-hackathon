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
