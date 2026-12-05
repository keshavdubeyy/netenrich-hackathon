-- SignalOps Phase 1 schema.
--
-- Tenant scoping: every customer-specific table carries tenant_id NOT NULL.
-- Child tables reference parents through composite foreign keys (child_id, tenant_id),
-- so the database itself rejects a row that points at another tenant's parent.
-- gen_random_uuid() is built into PostgreSQL 13+ (no extension needed).

-- ---------------------------------------------------------------------------
-- tenants
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                  text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  industry              text NOT NULL,
  plan                  text NOT NULL DEFAULT 'standard' CHECK (plan IN ('standard', 'business', 'enterprise')),
  -- Per-tenant ingest budget; enforced by the API in a later phase.
  ingest_rate_per_minute integer NOT NULL DEFAULT 6000 CHECK (ingest_rate_per_minute > 0),
  created_at            timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- api_keys: only a keyed hash is stored, never the plaintext key.
-- ---------------------------------------------------------------------------
CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name         text NOT NULL,
  -- Non-secret public prefix embedded in the key, used for O(1) lookup.
  key_prefix   text NOT NULL UNIQUE CHECK (key_prefix ~ '^[a-f0-9]{12}$'),
  -- HMAC-SHA256(pepper, full_key) as hex.
  key_hash     text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id);

-- ---------------------------------------------------------------------------
-- alerts: the immutable record of every event a customer sent us.
-- ---------------------------------------------------------------------------
CREATE TABLE alerts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- Customer-supplied idempotency key: retries of the same event are deduplicated.
  event_id     text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  severity     text NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
  -- Grouping key (hash of service/environment/alert_type) used to form incidents.
  fingerprint  text NOT NULL CHECK (length(fingerprint) BETWEEN 1 AND 128),
  service      text NOT NULL,
  environment  text NOT NULL,
  region       text,
  alert_type   text NOT NULL,
  title        text NOT NULL CHECK (length(title) <= 500),
  -- Original payload exactly as received; protected from modification by trigger below.
  payload      jsonb NOT NULL,
  occurred_at  timestamptz NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT alerts_tenant_event_uniq UNIQUE (tenant_id, event_id),
  -- Target for composite FKs from child tables.
  CONSTRAINT alerts_id_tenant_uniq UNIQUE (id, tenant_id)
);
CREATE INDEX alerts_tenant_received_idx ON alerts (tenant_id, received_at DESC);
CREATE INDEX alerts_tenant_fingerprint_idx ON alerts (tenant_id, fingerprint, occurred_at DESC);

-- Alerts are append-only evidence. Identity and payload columns may never change.
CREATE FUNCTION alerts_prevent_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.severity IS DISTINCT FROM OLD.severity
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
    RAISE EXCEPTION 'alerts are immutable (alert %)', OLD.id USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER alerts_immutable
  BEFORE UPDATE ON alerts
  FOR EACH ROW EXECUTE FUNCTION alerts_prevent_mutation();

-- ---------------------------------------------------------------------------
-- processing_jobs: durable work queue, exactly one job per alert.
-- Written in the same transaction as the alert, so an accepted alert always has a job.
-- ---------------------------------------------------------------------------
CREATE TABLE processing_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  alert_id      uuid NOT NULL,
  -- 0 = critical (highest), 1 = warning, 2 = info. Derived from alert severity at enqueue.
  priority      smallint NOT NULL CHECK (priority BETWEEN 0 AND 2),
  state         text NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending', 'processing', 'completed', 'failed', 'dead')),
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts  integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  run_after     timestamptz NOT NULL DEFAULT now(),
  locked_by     text,
  locked_until  timestamptz,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  CONSTRAINT processing_jobs_alert_uniq UNIQUE (alert_id),
  CONSTRAINT processing_jobs_alert_fk FOREIGN KEY (alert_id, tenant_id)
    REFERENCES alerts (id, tenant_id) ON DELETE CASCADE,
  -- A job being processed must hold a lease; a job not being processed must not.
  CONSTRAINT processing_jobs_lease_chk CHECK (
    (state = 'processing') = (locked_by IS NOT NULL AND locked_until IS NOT NULL)
  ),
  CONSTRAINT processing_jobs_completed_chk CHECK ((state = 'completed') = (completed_at IS NOT NULL))
);
-- Claim path: next runnable job for a given tenant, highest priority first.
CREATE INDEX processing_jobs_claim_idx ON processing_jobs (tenant_id, priority, run_after)
  WHERE state = 'pending';
-- Global critical-first scan across tenants.
CREATE INDEX processing_jobs_pending_priority_idx ON processing_jobs (priority, run_after)
  WHERE state = 'pending';
-- Lease recovery: find jobs whose worker died.
CREATE INDEX processing_jobs_lease_idx ON processing_jobs (locked_until)
  WHERE state = 'processing';

-- ---------------------------------------------------------------------------
-- incidents: groups of related alerts, the unit engineers are paged about.
-- ---------------------------------------------------------------------------
CREATE TABLE incidents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  fingerprint     text NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  severity        text NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
  title           text NOT NULL,
  alert_count     integer NOT NULL DEFAULT 0 CHECK (alert_count >= 0),
  first_seen_at   timestamptz NOT NULL,
  last_seen_at    timestamptz NOT NULL,
  acknowledged_at timestamptz,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT incidents_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT incidents_seen_order_chk CHECK (last_seen_at >= first_seen_at),
  CONSTRAINT incidents_resolved_chk CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);
-- At most one active (non-resolved) incident per tenant + fingerprint.
-- Concurrent workers racing to open the same incident: one wins, the other gets a
-- unique violation and attaches to the winner instead.
CREATE UNIQUE INDEX incidents_active_fingerprint_uniq ON incidents (tenant_id, fingerprint)
  WHERE status IN ('open', 'acknowledged');
CREATE INDEX incidents_tenant_status_idx ON incidents (tenant_id, status, last_seen_at DESC);

-- ---------------------------------------------------------------------------
-- incident_events: append-only timeline of each incident.
-- ---------------------------------------------------------------------------
CREATE TABLE incident_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  incident_id uuid NOT NULL,
  alert_id    uuid,
  event_type  text NOT NULL CHECK (event_type IN (
                'created', 'alert_attached', 'severity_changed',
                'acknowledged', 'resolved', 'reopened', 'notification_queued')),
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT incident_events_incident_fk FOREIGN KEY (incident_id, tenant_id)
    REFERENCES incidents (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT incident_events_alert_fk FOREIGN KEY (alert_id, tenant_id)
    REFERENCES alerts (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT incident_events_alert_required_chk CHECK (event_type <> 'alert_attached' OR alert_id IS NOT NULL)
);
CREATE INDEX incident_events_incident_idx ON incident_events (incident_id, created_at);
-- A retried job must not attach the same alert to an incident twice.
CREATE UNIQUE INDEX incident_events_alert_attached_uniq ON incident_events (incident_id, alert_id)
  WHERE event_type = 'alert_attached';
CREATE INDEX incident_events_alert_idx ON incident_events (alert_id) WHERE alert_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- notification_outbox: transactional outbox. Notifications are written in the same
-- transaction as the incident change that caused them, then delivered asynchronously.
-- ---------------------------------------------------------------------------
CREATE TABLE notification_outbox (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  incident_id     uuid NOT NULL,
  channel         text NOT NULL CHECK (channel IN ('pager', 'email', 'slack', 'webhook')),
  priority        smallint NOT NULL CHECK (priority BETWEEN 0 AND 2),
  -- Idempotency: the same logical notification is enqueued at most once per tenant.
  dedupe_key      text NOT NULL,
  payload         jsonb NOT NULL,
  state           text NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'dead')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  sent_at         timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_outbox_incident_fk FOREIGN KEY (incident_id, tenant_id)
    REFERENCES incidents (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT notification_outbox_dedupe_uniq UNIQUE (tenant_id, dedupe_key),
  CONSTRAINT notification_outbox_sent_chk CHECK ((state = 'sent') = (sent_at IS NOT NULL))
);
CREATE INDEX notification_outbox_dispatch_idx ON notification_outbox (priority, next_attempt_at)
  WHERE state = 'pending';
CREATE INDEX notification_outbox_incident_idx ON notification_outbox (incident_id);

-- ---------------------------------------------------------------------------
-- tenant_scheduling_state: per-tenant fairness bookkeeping for the worker scheduler.
-- Workers pick the tenant that has waited longest (last_served_at) and is under its
-- concurrency cap, so one tenant's backlog cannot monopolise workers.
-- ---------------------------------------------------------------------------
CREATE TABLE tenant_scheduling_state (
  tenant_id           uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  max_in_flight       integer NOT NULL DEFAULT 4 CHECK (max_in_flight > 0),
  in_flight           integer NOT NULL DEFAULT 0,
  last_served_at      timestamptz NOT NULL DEFAULT 'epoch',
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_scheduling_in_flight_chk CHECK (in_flight BETWEEN 0 AND max_in_flight)
);
CREATE INDEX tenant_scheduling_last_served_idx ON tenant_scheduling_state (last_served_at);
