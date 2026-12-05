# workers/

Phase 2 processing worker.

- `processor.ts`: claim a job fairly (critical first, then longest-waiting tenant, under `max_in_flight`),
  group its alert into an incident, complete it, retry/dead on failure, and recover expired leases.
- `run.ts`: the worker process (`npm run worker`), running `WORKER_CONCURRENCY` loops plus lease recovery.

See "Worker job lifecycle" in `docs/ARCHITECTURE.md`. Notification delivery is Phase 3.
