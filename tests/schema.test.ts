// Verifies that the database itself enforces the Phase 1 invariants.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';
import { expectSqlError, inRollback, resetTestDb } from './helpers';

const UNIQUE = '23505';
const FK = '23503';
const CHECK = '23514';
const INTEGRITY = '23000';

type Q = (sql: string, params?: unknown[]) => Promise<any>;

async function makeTenant(q: Q, slug: string): Promise<string> {
  const { rows } = await q(
    `INSERT INTO tenants (slug, name, industry) VALUES ($1, $1, 'saas') RETURNING id`, [slug]);
  return rows[0].id;
}

async function makeAlert(q: Q, tenantId: string, eventId: string, severity = 'critical'): Promise<string> {
  const { rows } = await q(
    `INSERT INTO alerts (tenant_id, event_id, severity, fingerprint, service, environment, alert_type, title, payload, occurred_at)
     VALUES ($1, $2, $3, 'fp1', 'api', 'production', 'service_down', 'api down', $4, now()) RETURNING id`,
    [tenantId, eventId, severity, JSON.stringify({ event_id: eventId, raw: true })]);
  return rows[0].id;
}

async function makeIncident(q: Q, tenantId: string, fingerprint = 'fp1', status = 'open'): Promise<string> {
  const { rows } = await q(
    `INSERT INTO incidents (tenant_id, fingerprint, status, severity, title, first_seen_at, last_seen_at, resolved_at)
     VALUES ($1, $2, $3, 'critical', 't', now(), now(), CASE WHEN $3 = 'resolved' THEN now() END) RETURNING id`,
    [tenantId, fingerprint, status]);
  return rows[0].id;
}

describe('schema invariants', () => {
  let pool: Pool;
  before(async () => {
    pool = await resetTestDb();
  });
  after(async () => {
    await pool.end();
  });

  it('every customer-specific table has a NOT NULL tenant_id', async () => {
    const tables = ['api_keys', 'alerts', 'processing_jobs', 'incidents', 'incident_events',
      'notification_outbox', 'tenant_scheduling_state'];
    const { rows } = await pool.query(
      `SELECT table_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name = ANY($1)`, [tables]);
    assert.equal(rows.length, tables.length);
    for (const r of rows) assert.equal(r.is_nullable, 'NO', `${r.table_name}.tenant_id must be NOT NULL`);
  });

  it('rejects a duplicate (tenant_id, event_id) but allows the same event_id for another tenant', () =>
    inRollback(pool, async (q) => {
      const a = await makeTenant(q, 'tenant-a');
      const b = await makeTenant(q, 'tenant-b');
      await makeAlert(q, a, 'evt-1');
      await expectSqlError(q, UNIQUE,
        `INSERT INTO alerts (tenant_id, event_id, severity, fingerprint, service, environment, alert_type, title, payload, occurred_at)
         VALUES ($1, 'evt-1', 'info', 'fp', 's', 'production', 't', 't', '{"event_id":"evt-1"}', now())`, [a]);
      await makeAlert(q, b, 'evt-1');
    }));

  it('rejects invalid severity and invalid job state', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-sev');
      await expectSqlError(q, CHECK,
        `INSERT INTO alerts (tenant_id, event_id, severity, fingerprint, service, environment, alert_type, title, payload, occurred_at)
         VALUES ($1, 'e', 'urgent', 'fp', 's', 'production', 't', 't', '{"event_id":"e"}', now())`, [t]);
      const alertId = await makeAlert(q, t, 'evt-state');
      await expectSqlError(q, CHECK,
        `INSERT INTO processing_jobs (tenant_id, alert_id, priority, state) VALUES ($1, $2, 0, 'done')`, [t, alertId]);
    }));

  it('allows exactly one processing job per alert', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-job');
      const alertId = await makeAlert(q, t, 'evt-job');
      await q(`INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, 0)`, [t, alertId]);
      await expectSqlError(q, UNIQUE,
        `INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, 0)`, [t, alertId]);
    }));

  it('rejects a job whose tenant differs from its alert tenant (composite FK)', () =>
    inRollback(pool, async (q) => {
      const a = await makeTenant(q, 'tenant-owner');
      const b = await makeTenant(q, 'tenant-intruder');
      const alertId = await makeAlert(q, a, 'evt-x');
      await expectSqlError(q, FK,
        `INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, 0)`, [b, alertId]);
    }));

  it('requires a lease while processing and no lease otherwise', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-lease');
      const alertId = await makeAlert(q, t, 'evt-lease');
      await expectSqlError(q, CHECK,
        `INSERT INTO processing_jobs (tenant_id, alert_id, priority, state) VALUES ($1, $2, 0, 'processing')`, [t, alertId]);
      await q(`INSERT INTO processing_jobs (tenant_id, alert_id, priority, state, locked_by, locked_until)
               VALUES ($1, $2, 0, 'processing', 'worker-1', now() + interval '30 seconds')`, [t, alertId]);
    }));

  it('preserves original alert payloads (alerts are immutable)', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-immut');
      const alertId = await makeAlert(q, t, 'evt-immut');
      await expectSqlError(q, INTEGRITY, `UPDATE alerts SET payload = '{"tampered":true}' WHERE id = $1`, [alertId]);
      await expectSqlError(q, INTEGRITY, `UPDATE alerts SET severity = 'info' WHERE id = $1`, [alertId]);
      const { rows } = await q(`SELECT payload FROM alerts WHERE id = $1`, [alertId]);
      assert.deepEqual(rows[0].payload, { event_id: 'evt-immut', raw: true });
    }));

  it('prevents duplicate active incidents per tenant+fingerprint, but allows one after resolution', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-inc');
      const other = await makeTenant(q, 'tenant-inc-other');
      const first = await makeIncident(q, t, 'fp-db');
      await expectSqlError(q, UNIQUE,
        `INSERT INTO incidents (tenant_id, fingerprint, status, severity, title, first_seen_at, last_seen_at)
         VALUES ($1, 'fp-db', 'acknowledged', 'critical', 't', now(), now())`, [t]);
      await makeIncident(q, other, 'fp-db'); // other tenants are independent
      await q(`UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE id = $1`, [first]);
      await makeIncident(q, t, 'fp-db'); // a new active incident is now allowed
    }));

  it('rejects attaching the same alert to an incident twice', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-attach');
      const alertId = await makeAlert(q, t, 'evt-attach');
      const inc = await makeIncident(q, t);
      const sql = `INSERT INTO incident_events (tenant_id, incident_id, alert_id, event_type) VALUES ($1, $2, $3, 'alert_attached')`;
      await q(sql, [t, inc, alertId]);
      await expectSqlError(q, UNIQUE, sql, [t, inc, alertId]);
    }));

  it('deduplicates outbox notifications and blocks cross-tenant incident references', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-outbox');
      const other = await makeTenant(q, 'tenant-outbox-other');
      const inc = await makeIncident(q, t);
      const sql = `INSERT INTO notification_outbox (tenant_id, incident_id, channel, priority, dedupe_key, payload)
                   VALUES ($1, $2, 'pager', 0, 'incident-opened', '{}')`;
      await q(sql, [t, inc]);
      await expectSqlError(q, UNIQUE, sql, [t, inc]);
      await expectSqlError(q, FK, sql, [other, inc]);
    }));

  it('keeps tenant in_flight within [0, max_in_flight]', () =>
    inRollback(pool, async (q) => {
      const t = await makeTenant(q, 'tenant-sched');
      // The row itself is created by the tenants trigger (migration 002).
      await q(`UPDATE tenant_scheduling_state SET max_in_flight = 2 WHERE tenant_id = $1`, [t]);
      await expectSqlError(q, CHECK, `UPDATE tenant_scheduling_state SET in_flight = 3 WHERE tenant_id = $1`, [t]);
      await expectSqlError(q, CHECK, `UPDATE tenant_scheduling_state SET in_flight = -1 WHERE tenant_id = $1`, [t]);
    }));

  it('migrations are idempotent on rerun', async () => {
    const result = await runMigrations(pool);
    assert.deepEqual(result.applied, []);
  });
});
