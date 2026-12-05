// Regression tests for the fixes from the independent Phase 1 review (migration 002 and tooling).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import type { Pool } from 'pg';
import { expectSqlError, inRollback, resetTestDb } from './helpers';

const CHECK = '23514';
const INTEGRITY = '23000';
type Q = (sql: string, params?: unknown[]) => Promise<any>;

async function tenant(q: Q, slug: string, plan = 'standard'): Promise<string> {
  const { rows } = await q(`INSERT INTO tenants (slug, name, industry, plan) VALUES ($1, $1, 'saas', $2) RETURNING id`, [slug, plan]);
  return rows[0].id;
}
async function alert(q: Q, tenantId: string, eventId: string, severity: string): Promise<string> {
  const { rows } = await q(
    `INSERT INTO alerts (tenant_id, event_id, severity, fingerprint, service, environment, alert_type, title, payload, occurred_at)
     VALUES ($1, $2, $3, 'fp', 'api', 'production', 'service_down', 't', $4, now()) RETURNING id`,
    [tenantId, eventId, severity, JSON.stringify({ event_id: eventId })]);
  return rows[0].id;
}
const ALERT_SQL = `INSERT INTO alerts (tenant_id, event_id, severity, fingerprint, service, environment, alert_type, title, payload, occurred_at)
                   VALUES ($1, $2, 'info', 'fp', 'api', 'production', 't', 't', $3, now())`;

describe('integrity hardening (migration 002)', () => {
  let pool: Pool;
  before(async () => {
    pool = await resetTestDb();
  });
  after(async () => {
    await pool.end();
  });

  it('is applied as a separate migration and leaves 001 untouched', async () => {
    const { rows } = await pool.query(`SELECT filename FROM schema_migrations ORDER BY filename`);
    const files = rows.map((r) => r.filename);
    assert.deepEqual(files.slice(0, 2), ['001_initial_schema.sql', '002_integrity_hardening.sql']);
  });

  it('rejects a job whose priority does not match its alert severity, on insert and on update', () =>
    inRollback(pool, async (q) => {
      const t = await tenant(q, 'prio');
      const crit = await alert(q, t, 'c1', 'critical');
      const info = await alert(q, t, 'i1', 'info');
      await expectSqlError(q, CHECK, `INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, 2)`, [t, crit]);
      await expectSqlError(q, CHECK, `INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, 0)`, [t, info]);
      await q(`INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, 0)`, [t, crit]);
      await expectSqlError(q, CHECK, `UPDATE processing_jobs SET priority = 1 WHERE alert_id = $1`, [crit]);
      // State changes that do not touch priority still work.
      await q(`UPDATE processing_jobs SET attempts = 1 WHERE alert_id = $1`, [crit]);
    }));

  it('rejects an alert whose payload.event_id is missing or differs from event_id', () =>
    inRollback(pool, async (q) => {
      const t = await tenant(q, 'payload');
      await expectSqlError(q, CHECK, ALERT_SQL, [t, 'e1', '{}']);
      await expectSqlError(q, CHECK, ALERT_SQL, [t, 'e1', '{"event_id":"other"}']);
      await expectSqlError(q, CHECK, ALERT_SQL, [t, 'e1', '{"event_id":null}']);
      await q(ALERT_SQL, [t, 'e1', '{"event_id":"e1","extra":1}']);
    }));

  it('blocks deleting or truncating alerts in normal operation', () =>
    inRollback(pool, async (q) => {
      const t = await tenant(q, 'del-alert');
      const a = await alert(q, t, 'd1', 'warning');
      await expectSqlError(q, INTEGRITY, `DELETE FROM alerts WHERE id = $1`, [a]);
      await expectSqlError(q, INTEGRITY, `TRUNCATE alerts CASCADE`);
      const { rows } = await q(`SELECT count(*)::int AS n FROM alerts WHERE id = $1`, [a]);
      assert.equal(rows[0].n, 1);
    }));

  it('blocks deleting or truncating tenants (which would cascade to their alerts)', () =>
    inRollback(pool, async (q) => {
      const t = await tenant(q, 'del-tenant');
      await alert(q, t, 'd2', 'info');
      await expectSqlError(q, INTEGRITY, `DELETE FROM tenants WHERE id = $1`, [t]);
      await expectSqlError(q, INTEGRITY, `TRUNCATE tenants CASCADE`);
    }));

  it('allows a deliberate administrative purge only with the transaction-scoped opt-in', () =>
    inRollback(pool, async (q) => {
      const t = await tenant(q, 'purge');
      const a = await alert(q, t, 'p1', 'info');
      await q(`INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, 2)`, [t, a]);
      await q(`SAVEPOINT purge`);
      await q(`SET LOCAL signalops.allow_destructive_delete = 'on'`);
      await q(`DELETE FROM tenants WHERE id = $1`, [t]);
      const { rows } = await q(`SELECT (SELECT count(*) FROM alerts WHERE tenant_id = $1)::int AS alerts,
                                       (SELECT count(*) FROM processing_jobs WHERE tenant_id = $1)::int AS jobs`, [t]);
      assert.deepEqual(rows[0], { alerts: 0, jobs: 0 });
      await q(`ROLLBACK TO SAVEPOINT purge`);
      // Rolling back the savepoint also undoes SET LOCAL: the guard is active again.
      await expectSqlError(q, INTEGRITY, `DELETE FROM alerts WHERE id = $1`, [a]);
    }));

  it('the opt-in does not leak to later transactions on the same connection', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL signalops.allow_destructive_delete = 'on'`);
      await client.query('COMMIT');
      const { rows } = await client.query(`SELECT destructive_delete_allowed() AS allowed`);
      assert.equal(rows[0].allowed, false);
    } finally {
      client.release();
    }
  });

  it('creates a scheduling row for every new tenant, sized by plan', () =>
    inRollback(pool, async (q) => {
      const std = await tenant(q, 'sched-std');
      const ent = await tenant(q, 'sched-ent', 'enterprise');
      const { rows } = await q(
        `SELECT tenant_id, max_in_flight, in_flight FROM tenant_scheduling_state WHERE tenant_id = ANY($1) ORDER BY max_in_flight`,
        [[std, ent]]);
      assert.deepEqual(rows.map((r: any) => [r.tenant_id, r.max_in_flight, r.in_flight]), [[std, 4, 0], [ent, 8, 0]]);
    }));
});

describe('build configuration', () => {
  it('production build excludes tests; typecheck still covers them', () => {
    const build = JSON.parse(readFileSync('tsconfig.build.json', 'utf8'));
    const base = JSON.parse(readFileSync('tsconfig.json', 'utf8'));
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    assert.deepEqual(build.include, ['src/**/*.ts']);
    assert.ok(build.exclude.includes('tests'));
    assert.ok(base.include.includes('tests/**/*.ts'));
    assert.match(pkg.scripts.build, /tsconfig\.build\.json/);
    assert.match(pkg.scripts.typecheck, /tsconfig\.json/);
  });
});
