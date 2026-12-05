-- Notifications: link each outbox row to the alert that triggered it (for latency measurement)
-- and record what the receiver actually got, with its own timestamp.

ALTER TABLE notification_outbox ADD COLUMN alert_id uuid;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_alert_fk
  FOREIGN KEY (alert_id, tenant_id) REFERENCES alerts (id, tenant_id) ON DELETE CASCADE;

-- Written by the local notification receiver, not by the dispatcher.
-- Delivery is at-least-once; a redelivery increments delivery_count and keeps the first received_at.
CREATE TABLE notification_receipts (
  outbox_id      bigint PRIMARY KEY REFERENCES notification_outbox (id) ON DELETE CASCADE,
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  received_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivery_count integer NOT NULL DEFAULT 1 CHECK (delivery_count >= 1),
  payload        jsonb NOT NULL
);
CREATE INDEX notification_receipts_received_idx ON notification_receipts (received_at DESC);

-- Read-API support: dead/failed jobs per tenant and recent incidents.
CREATE INDEX processing_jobs_tenant_state_idx ON processing_jobs (tenant_id, state) WHERE state <> 'completed';
CREATE INDEX incidents_updated_idx ON incidents (updated_at DESC);
