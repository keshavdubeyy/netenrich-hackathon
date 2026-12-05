# SignalOps architecture

This document covers the Phase 1 foundation and the design the schema is built to support.
Items marked **(planned)** do not exist in code yet.

## 1. Data flow (target design)

```
 customer monitoring tool
          │  POST /v1/alerts   (planned, Phase 2)
          ▼
 ┌─────────────────────┐   one transaction:
 │ API (Express)       │── INSERT alerts ... ON CONFLICT (tenant_id, event_id) DO NOTHING
 │ auth: API key→tenant│── INSERT processing_jobs (priority from severity)
 └─────────────────────┘   → 202 Accepted only after COMMIT
          │
          ▼
 ┌─────────────────────┐   claims with FOR UPDATE SKIP LOCKED
 │ workers (planned)   │   tenant chosen by tenant_scheduling_state (longest-waiting,
 │                     │   under max_in_flight); within a tenant, critical first
 └─────────────────────┘
          │  one transaction:
          │  upsert incident (unique active per tenant+fingerprint)
          │  INSERT incident_events (alert_attached)
          │  INSERT notification_outbox (only on open / escalation, dedupe_key)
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
| `alerts` | Immutable record of every received event | `UNIQUE (tenant_id, event_id)`; severity CHECK; `payload jsonb NOT NULL`; update trigger blocks changes to payload, identity, severity, fingerprint and timestamps |
| `processing_jobs` | Durable work queue | `UNIQUE (alert_id)`; composite FK to the alert; state and priority CHECKs; lease CHECK (`processing` ⇔ lease set); `completed` ⇔ `completed_at` |
| `incidents` | Groups of related alerts (what gets paged) | Partial unique index `(tenant_id, fingerprint) WHERE status IN ('open','acknowledged')`; `resolved` ⇔ `resolved_at`; `last_seen_at ≥ first_seen_at` |
| `incident_events` | Append-only incident timeline | Composite FKs to the incident and alert; `alert_attached` must reference an alert and is unique per (incident, alert) |
| `notification_outbox` | Transactional outbox | `UNIQUE (tenant_id, dedupe_key)`; composite FK to the incident; `sent` ⇔ `sent_at` |
| `tenant_scheduling_state` | Fairness bookkeeping | `0 ≤ in_flight ≤ max_in_flight`; `last_served_at` index |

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

### Fairness: priority plus per-tenant scheduling (planned use)
- `processing_jobs.priority` (0 = critical) and the index `(tenant_id, priority, run_after) WHERE pending` let a worker take the top-priority job of a chosen tenant cheaply.
- `tenant_scheduling_state` lets the scheduler pick the tenant that has waited longest and is below `max_in_flight`. A tenant with a 150,000-alert backlog then holds at most `max_in_flight` workers, while the other 499 tenants keep being served. This works like round-robin across tenants instead of FIFO across all alerts.
- To meet the 30-second critical SLO: critical jobs jump ahead of the tenant's warning and info backlog. A global critical-first index exists for a "critical lane" if measurements show it is needed.
- **Trade-off:** Strict per-tenant fairness can leave capacity idle when only one tenant has work. Phase 2 should let workers borrow idle capacity.

### Accept first, shape later (open decision for Phase 2)
- Rejecting alerts with 429 under load conflicts with "no alert lost", because not every sender retries reliably. The preferred approach is to **accept and persist everything cheaply** (two small inserts) and apply fairness at **processing** time.
- `tenants.ingest_rate_per_minute` exists as an **abuse ceiling**. Its seeded values (3k / 6k / 20k per minute by plan) are placeholders, and Phase 2 must decide whether and how to enforce them.

### Transactional outbox for notifications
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

## 4. What Phase 1 deliberately does not do

- No ingestion route, workers, grouping, escalation or notification delivery.
- No load or performance testing, and therefore no performance claims.
- No partitioning, read replicas, caching or message broker. These will be considered only if measurements justify them.
