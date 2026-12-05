# workers/

Intentionally empty in Phase 1.

Phase 2 will add the processing worker here: it claims rows from `processing_jobs`
with `FOR UPDATE SKIP LOCKED`, choosing tenants fairly via `tenant_scheduling_state`
and critical-priority jobs first. The schema and indexes it needs already exist
(see `src/db/migrations/001_initial_schema.sql` and `docs/ARCHITECTURE.md`).
