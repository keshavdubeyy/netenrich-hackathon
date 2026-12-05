-- Integrity hardening from the independent Phase 1 review.
-- 001_initial_schema.sql is already applied (and checksummed), so every change lives here.

-- ---------------------------------------------------------------------------
-- 1. Job priority must match the alert's severity.
--    Alert severity is immutable (alerts_immutable trigger), so checking on job
--    INSERT and on UPDATE of priority/alert_id is sufficient.
-- ---------------------------------------------------------------------------
CREATE FUNCTION severity_priority(sev text) RETURNS smallint
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE sev WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 WHEN 'info' THEN 2 END::smallint
$$;

CREATE FUNCTION processing_jobs_check_priority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sev text;
BEGIN
  SELECT severity INTO sev FROM alerts WHERE id = NEW.alert_id;
  -- A missing alert is reported by the composite foreign key, not here.
  IF sev IS NOT NULL AND NEW.priority IS DISTINCT FROM severity_priority(sev) THEN
    RAISE EXCEPTION 'job priority % does not match % alert %', NEW.priority, sev, NEW.alert_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER processing_jobs_priority_matches_severity
  BEFORE INSERT OR UPDATE OF priority, alert_id ON processing_jobs
  FOR EACH ROW EXECUTE FUNCTION processing_jobs_check_priority();

-- ---------------------------------------------------------------------------
-- 2. The stored payload's event_id must equal the event_id column.
--    Existing rows are validated when the constraint is added.
-- ---------------------------------------------------------------------------
ALTER TABLE alerts ADD CONSTRAINT alerts_payload_event_id_chk
  CHECK (payload->>'event_id' IS NOT NULL AND payload->>'event_id' = event_id);

-- ---------------------------------------------------------------------------
-- 3. Accepted alerts and tenants cannot be deleted (or truncated) in normal operation.
--    A deliberate administrative purge must opt in inside its own transaction:
--      BEGIN; SET LOCAL signalops.allow_destructive_delete = 'on'; DELETE ...; COMMIT;
--    See "Data retention and deletion" in docs/ARCHITECTURE.md.
-- ---------------------------------------------------------------------------
CREATE FUNCTION destructive_delete_allowed() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('signalops.allow_destructive_delete', true), '') = 'on'
$$;

CREATE FUNCTION prevent_destructive_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT destructive_delete_allowed() THEN
    RAISE EXCEPTION '% on % is blocked: accepted data is retained (see docs/ARCHITECTURE.md, data retention)',
      TG_OP, TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN CASE WHEN TG_LEVEL = 'ROW' THEN OLD ELSE NULL END;
END;
$$;

CREATE TRIGGER alerts_prevent_delete BEFORE DELETE ON alerts
  FOR EACH ROW EXECUTE FUNCTION prevent_destructive_delete();
CREATE TRIGGER alerts_prevent_truncate BEFORE TRUNCATE ON alerts
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_destructive_delete();
CREATE TRIGGER tenants_prevent_delete BEFORE DELETE ON tenants
  FOR EACH ROW EXECUTE FUNCTION prevent_destructive_delete();
CREATE TRIGGER tenants_prevent_truncate BEFORE TRUNCATE ON tenants
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_destructive_delete();

-- ---------------------------------------------------------------------------
-- 4. Every tenant gets a scheduling row, so the worker can never silently skip
--    a tenant created outside the seed script.
-- ---------------------------------------------------------------------------
CREATE FUNCTION tenants_create_scheduling_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO tenant_scheduling_state (tenant_id, max_in_flight)
  VALUES (NEW.id, CASE WHEN NEW.plan = 'enterprise' THEN 8 ELSE 4 END)
  ON CONFLICT (tenant_id) DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE TRIGGER tenants_scheduling_state AFTER INSERT ON tenants
  FOR EACH ROW EXECUTE FUNCTION tenants_create_scheduling_state();

INSERT INTO tenant_scheduling_state (tenant_id, max_in_flight)
SELECT id, CASE WHEN plan = 'enterprise' THEN 8 ELSE 4 END FROM tenants
ON CONFLICT (tenant_id) DO NOTHING;
