# SignalOps architecture

This document covers Phases 1 and 2 and the design the schema is built to support.
Items marked **(planned)** do not exist in code yet.

## 1. Data flow (target design)

```
 customer monitoring tool
          │  POST /v1/alerts   (Phase 2, implemented)
          ▼
 ┌─────────────────────┐   one transaction:
 │ API (Express)       │── INSERT alerts ... ON CONFLICT (tenant_id, event_id) DO NOTHING
 │ auth: API key→tenant│── INSERT processing_jobs (priority from severity)
 └─────────────────────┘   → 202 Accepted only after COMMIT
          │
          ▼
 ┌─────────────────────┐   claims with FOR UPDATE SKIP LOCKED
 │ workers (Phase 2)   │   tenant chosen by tenant_scheduling_state: most urgent pending
 │                     │   job first, then longest-waiting, only under max_in_flight
 └─────────────────────┘
          │  one transaction:
          │  upsert incident (unique active per tenant+fingerprint)
          │  INSERT incident_events (alert_attached)
          │  INSERT notification_outbox (planned, Phase 3: on open / escalation, dedupe_key)
          ▼
 ┌─────────────────────┐
 │ dispatcher (planned)│── pager / email / slack / webhook
 └─────────────────────┘
```

## 2. Schema and relationships

```
tenants 1──* api_keys
tenants 1──1 tenant_scheduling_state
tenants 1──* alerts 1──1 processing_jobs          (FK (alert_id, tenant_id) → alerts(id, tenant_id))
tenants 1──* incidents 1──* incident_events        (FK (incident_id, tenant_id) → incidents(id, tenant_id))
                     │            └── *──0..1 alerts (FK (alert_id, tenant_id) → alerts(id, tenant_id))
                     └── 1──* notification_outbox  (FK (incident_id, tenant_id) → incidents(id, tenant_id))
```

| Table | Purpose | Key constraints |
|---|---|---|
| `tenants` | Customer organisations | `slug` unique and format-checked; `plan` is an enum CHECK |
| `api_keys` | Credentials | `key_prefix` unique (lookup); `key_hash` = HMAC-SHA256 hex; `revoked_at` for revocation |
| `alerts` | Immutable record of every received event | `UNIQUE (tenant_id, event_id)`; severity CHECK; `payload jsonb NOT NULL`; `payload->>'event_id' = event_id` CHECK (002); update trigger blocks changes to payload, identity, severity, fingerprint and timestamps; DELETE/TRUNCATE blocked (002) |
| `processing_jobs` | Durable work queue | `UNIQUE (alert_id)`; composite FK to the alert; state and priority CHECKs; trigger: priority must equal the alert's severity rank (002); lease CHECK (`processing` ⇔ lease set); `completed` ⇔ `completed_at` |
| `incidents` | Groups of related alerts (what gets paged) | Partial unique index `(tenant_id, fingerprint) WHERE status IN ('open','acknowledged')`; `resolved` ⇔ `resolved_at`; `last_seen_at ≥ first_seen_at` |
| `incident_events` | Append-only incident timeline | Composite FKs to the incident and alert; `alert_attached` must reference an alert and is unique per (incident, alert) |
| `notification_outbox` | Transactional outbox | `UNIQUE (tenant_id, dedupe_key)`; composite FK to the incident; `sent` ⇔ `sent_at` |
| `tenant_scheduling_state` | Fairness bookkeeping | `0 ≤ in_flight ≤ max_in_flight`; `last_served_at` index; a row is created by trigger for every new tenant (002) |
| `tenants` | (see above) | DELETE/TRUNCATE blocked (002), because deleting a tenant would cascade to its alerts |

Indexes are partial where the hot path only touches a small subset. Examples: `processing_jobs ... WHERE state='pending'`, and `notification_outbox ... WHERE state='pending'`. Completed rows, which will be most rows, then cost nothing on the claim path.

## 3. Decisions and trade-offs

### PostgreSQL as both the system of record and the job queue
- **Why:** The alert and its job are written in **one ACID transaction**. Once we return 2xx, both exist. There is no dual write to a separate broker that could fail halfway, which is the most common way alerts get "lost". It is also one dependency to run in a hackathon. `FOR UPDATE SKIP LOCKED` is a well-established pattern for concurrent queue consumers.
- **Trade-off:** One primary database limits throughput. High job churn creates vacuum pressure. The target (≈667/s average, ≈2,000/s assumed peak) is a load we expect a single well-indexed Postgres to handle, but **this has not been measured yet**.
- **Exit path:** If load tests show the limit, keep Postgres as the system of record and add a log such as Kafka or SQS fed from an outbox. Partition `alerts` by time.

### Tenant scoping enforced by the database, not just by application code
- Every customer table has `tenant_id NOT NULL`. Child tables use composite foreign keys `(parent_id, tenant_id)`, so a job, incident event or notification **cannot** point at another tenant's row, even if application code has a bug. Tests check this.
- **Trade-off:** Some extra index space, because each parent carries an additional `UNIQUE (id, tenant_id)`.

### Idempotency through natural keys
- `UNIQUE (tenant_id, event_id)` makes ingest retries safe.
- `UNIQUE (alert_id)` on jobs means a job is never enqueued twice.
- Unique `alert_attached` per incident means a retried worker cannot double-count an alert.
- `UNIQUE (tenant_id, dedupe_key)` on the outbox means each notification is sent at most once logically.
- Together these allow **at-least-once** processing with **effectively-once** results.

### One active incident per fingerprint (partial unique index)
- Concurrent workers can race to open the same incident. The index guarantees only one wins. The loser gets `23505` and attaches to the winner. This is the main defence against flooding on-call: 200,000 alerts collapse into one incident per distinct failure, not 200,000 pages.
- **Trade-off:** The fingerprint definition (`service|environment|alert_type`) is a judgement call. Too coarse merges unrelated problems; too fine floods. It lives in one function (`computeFingerprint`) so it is easy to change.

### Immutable alerts (trigger)
- "Preserve original alert payloads" is enforced by a `BEFORE UPDATE` trigger, not by convention. Derived state (incident, job status) lives in other tables.
- **Trade-off:** Fixing bad data requires a privileged, deliberate action (drop the trigger, or delete and re-insert). That is intended.

### Fairness: priority plus per-tenant scheduling (implemented in Phase 2)
- `processing_jobs.priority` (0 = critical) and the index `(tenant_id, priority, run_after) WHERE pending` let a worker take the top-priority job of a chosen tenant cheaply.
- `tenant_scheduling_state` lets the scheduler pick the tenant that has waited longest and is below `max_in_flight`. A tenant with a 150,000-alert backlog then holds at most `max_in_flight` workers, while the other 499 tenants keep being served. This works like round-robin across tenants instead of FIFO across all alerts.
- To meet the 30-second critical SLO: critical jobs jump ahead of the tenant's warning and info backlog. A global critical-first index exists for a "critical lane" if measurements show it is needed.
- **Trade-off:** Strict per-tenant fairness can leave capacity idle when only one tenant has work: that tenant is processed by at most `max_in_flight` workers. Not yet addressed; a later phase could let workers borrow idle capacity.

### Worker job lifecycle (Phase 2)
- **Claim transaction:** lock one eligible `tenant_scheduling_state` row with `FOR UPDATE SKIP LOCKED` (ordered by the tenant's most urgent pending priority, then `last_served_at`), lease that tenant's most urgent job (`state='processing'`, `locked_by`, `locked_until = now() + 30 s`, `attempts + 1`), and increment `in_flight`.
- **Complete transaction:** re-lock the job and check this worker still holds the lease, attach the alert to the active incident (or create it), mark the job `completed`, decrement `in_flight`.
- **Failure:** retry with backoff `min(60 s, 2^attempts)`, or `dead` after `max_attempts` (5). The alert itself is never touched.
- **Lease recovery:** expired leases go back to `pending` (or `dead`), and the tenant's `in_flight` is decremented in the same statement.
- **Invariant (tested):** `in_flight` = number of the tenant's jobs in `processing`. Every transition out of `processing` decrements it in the same transaction.
- A worker whose lease expired and was reassigned cannot complete the job (`lost_lease`), and `alert_attached` is unique per (incident, alert), so an alert is attached at most once.

### Accept first, shape later
- Rejecting alerts with 429 under load conflicts with "no alert lost", because not every sender retries reliably. The preferred approach is to **accept and persist everything cheaply** (two small inserts) and apply fairness at **processing** time.
- Phase 2 follows this: ingestion is not rate limited. `tenants.ingest_rate_per_minute` (seeded 3k / 6k / 20k per minute by plan) is a placeholder for a possible abuse ceiling and is **not enforced**. This remains an open decision.

### Data retention and deletion
Accepted alerts are evidence, and "no alert lost" includes not losing them after they are stored.
- **Normal operation (enforced by the database, migration 002):** `DELETE` and `TRUNCATE` on `alerts` and `tenants` are rejected by triggers (SQLSTATE 23000). The API and workers never delete either. Alert content cannot be updated (`alerts_immutable`). Processing jobs, incident events and outbox rows may still be cleaned up later, because they are derived state.
- **Controlled administrative deletion** (for example a contractual tenant offboarding or a data-subject erasure request) must be an explicit, reviewed operation in its own transaction:
  ```sql
  BEGIN;
  SET LOCAL signalops.allow_destructive_delete = 'on';   -- scoped to this transaction only
  DELETE FROM tenants WHERE id = '<tenant uuid>';         -- cascades to the tenant's alerts, jobs, incidents
  COMMIT;
  ```
  The setting is transaction-local (`SET LOCAL`) and does not carry over to later transactions on a pooled connection (tested). Record who ran it, why, and the ticket reference outside the database.
- **Retention policy:** no automatic expiry exists yet. Until a retention period is agreed with customers, alerts are kept indefinitely. When one is agreed, implement it as a scheduled administrative job that uses the same opt-in, deletes in bounded batches, and logs counts; time-partitioning `alerts` would allow dropping old partitions instead of deleting rows.
- **Limitation:** the application currently connects as the role that owns the tables, and an owner can disable triggers. The guard prevents accidental deletion by application code and by mistaken manual queries; it is not protection against a deliberate owner. For production, run the API and workers as a separate non-owner role without `DELETE` privilege on `alerts` and `tenants`.

### Transactional outbox for notifications (planned, Phase 3)
- A notification row is written in the same transaction as the incident change that caused it, then delivered asynchronously with retries. A crash can never produce "incident opened, page never sent" or "page sent, incident not recorded".

### API keys: prefix + HMAC-SHA256 with a pepper
- Keys contain 256 bits of randomness, so a fast keyed hash is safe. bcrypt or argon2 protect *low-entropy passwords*, and would add tens of milliseconds of CPU per request during a 667 req/s burst.
- The prefix allows an indexed lookup. Comparison is constant-time. The pepper lives only in the environment, so a database dump alone cannot be used to test guesses.
- The tenant is always taken from the key, never from the body.

### Small, explicit tooling
- **pg + raw parameterized SQL** instead of an ORM: the invariants above are Postgres features (partial unique indexes, composite FKs, triggers, `SKIP LOCKED`), and raw SQL keeps them visible.
- **A ~80-line migration runner** instead of a framework: forward-only, checksummed (edited migrations are rejected), transactional and advisory-locked.
- **node:test + supertest:** no extra test framework.
- **`/health` vs `/ready`:** liveness never depends on the database, so a DB outage does not make an orchestrator restart healthy API processes. Readiness takes the instance out of rotation instead.

## 4. What is deliberately not done yet

- No notification delivery or paging (Phase 3). The outbox table exists but nothing writes to it.
- No incident acknowledge/resolve API.
- No rate limiting.
- No load or performance testing, and therefore no performance, zero-loss-under-burst or 30-second-delivery claims.
- No partitioning, read replicas, caching or message broker. These will be considered only if measurements justify them.
