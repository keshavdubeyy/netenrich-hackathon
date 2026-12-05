import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Pool } from 'pg';
import { computeFingerprint, SEVERITY_PRIORITY, type Severity } from '../src/services/alertModel';
import { ingestAlert, validateAlert } from '../src/services/ingest';
import { seedDatabase } from '../src/seed/seed';
import { claimJob, processJob, processNext, recoverExpiredLeases } from '../src/workers/processor';
import { resetTestDb, TEST_PEPPER } from './helpers';

let seq = 0;
async function enqueue(pool: Pool, tenantId: string, severity: Severity, opts: { service?: string; type?: string } = {}) {
  const v = validateAlert({
    event_id: `w-${++seq}`, severity, service: opts.service ?? 'api', environment: 'production',
    alert_type: opts.type ?? 'service_down', title: `${severity} ${seq}`, occurred_at: new Date().toISOString(),
  });
  assert.ok(v.ok);
  return (await ingestAlert(pool, tenantId, (v as Extract<typeof v, { ok: true }>).alert)).alertId;
}

async function makeTenant(pool: Pool, slug: string, maxInFlight = 4): Promise<string> {
  const { rows } = await pool.query(`INSERT INTO tenants (slug, name, industry) VALUES ($1, $1, 'saas') RETURNING id`, [slug]);
  await pool.query(`UPDATE tenant_scheduling_state SET max_in_flight = $2 WHERE tenant_id = $1`, [rows[0].id, maxInFlight]);
  return rows[0].id;
}

async function inFlightConsistent(pool: Pool) {
  const { rows } = await pool.query(`
    SELECT count(*)::int AS bad FROM tenant_scheduling_state s
    WHERE s.in_flight <> (SELECT count(*) FROM processing_jobs j WHERE j.tenant_id = s.tenant_id AND j.state = 'processing')`);
  assert.equal(rows[0].bad, 0, 'in_flight must equal the number of processing jobs per tenant');
}

describe('processing worker: scheduling', () => {
  let pool: Pool;
  beforeEach(async () => {
    if (pool) await pool.end();
    pool = await resetTestDb();
  });
  after(async () => {
    await pool.end();
  });

  it('processes critical jobs before warning and info, regardless of arrival order', async () => {
    const t = await makeTenant(pool, 'order');
    await enqueue(pool, t, 'info');
    await enqueue(pool, t, 'warning');
    const crit = await enqueue(pool, t, 'critical');
    const first = await claimJob(pool, { workerId: 'w1' });
    assert.equal(first?.alertId, crit);
    assert.equal(first?.priority, SEVERITY_PRIORITY.critical);
  });

  it('a critical job in a quiet tenant beats a noisy tenant backlog', async () => {
    const noisy = await makeTenant(pool, 'noisy', 100);
    const quiet = await makeTenant(pool, 'quiet');
    for (let i = 0; i < 30; i++) await enqueue(pool, noisy, 'warning');
    const crit = await enqueue(pool, quiet, 'critical');
    const first = await claimJob(pool, { workerId: 'w1' });
    assert.equal(first?.alertId, crit);
  });

  it('round-robins across tenants at equal priority instead of draining one backlog first', async () => {
    const big = await makeTenant(pool, 'big', 100);
    const small = await makeTenant(pool, 'small');
    for (let i = 0; i < 20; i++) await enqueue(pool, big, 'warning');
    await enqueue(pool, small, 'warning');
    const tenants: string[] = [];
    for (let i = 0; i < 2; i++) {
      const out = await processNext(pool, { workerId: 'w1' });
      assert.equal(out.kind, 'completed');
      if (out.kind === 'completed') tenants.push(out.job.tenantId);
    }
    assert.ok(tenants.includes(small), 'small tenant must be served within the first two jobs');
  });

  it('never leases more than max_in_flight jobs for one tenant', async () => {
    const t = await makeTenant(pool, 'capped', 2);
    for (let i = 0; i < 5; i++) await enqueue(pool, t, 'critical');
    const claims = [];
    for (let i = 0; i < 5; i++) claims.push(await claimJob(pool, { workerId: `w${i}` }));
    assert.equal(claims.filter(Boolean).length, 2);
    await inFlightConsistent(pool);
    await processJob(pool, claims[0]!, { workerId: 'w0' });
    assert.ok(await claimJob(pool, { workerId: 'w9' }), 'a freed slot can be reused');
    await inFlightConsistent(pool);
  });
});

describe('processing worker: incidents and reliability', () => {
  let pool: Pool;
  let tenant: string;
  before(async () => {
    pool = await resetTestDb();
    tenant = await makeTenant(pool, 'rel', 50);
  });
  after(async () => {
    await pool.end();
  });

  it('groups alerts with the same fingerprint into one incident and escalates severity', async () => {
    const a1 = await enqueue(pool, tenant, 'warning', { service: 'db', type: 'replication_lag' });
    const a2 = await enqueue(pool, tenant, 'critical', { service: 'db', type: 'replication_lag' });
    const o1 = await processNext(pool, { workerId: 'w1' });
    const o2 = await processNext(pool, { workerId: 'w1' });
    assert.equal(o1.kind, 'completed');
    assert.equal(o2.kind, 'completed');
    const fp = computeFingerprint({ service: 'db', environment: 'production', alertType: 'replication_lag' });
    const { rows } = await pool.query(
      `SELECT id, severity, alert_count, status FROM incidents WHERE tenant_id = $1 AND fingerprint = $2`, [tenant, fp]);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].severity, rows[0].alert_count, rows[0].status], ['critical', 2, 'open']);
    const ev = await pool.query(`SELECT event_type, alert_id FROM incident_events WHERE incident_id = $1 ORDER BY id`, [rows[0].id]);
    const types = ev.rows.map((r) => r.event_type);
    assert.deepEqual(types.filter((x) => x === 'alert_attached').length, 2);
    assert.ok(types.includes('created'));
    // Critical is processed first, so the incident opens as critical and no escalation is needed.
    assert.ok(ev.rows.some((r) => r.event_type === 'alert_attached' && r.alert_id === a1));
    assert.ok(ev.rows.some((r) => r.event_type === 'alert_attached' && r.alert_id === a2));
  });

  it('records severity_changed when a later alert is more severe', async () => {
    await enqueue(pool, tenant, 'info', { service: 'cache', type: 'memory_pressure' });
    await processNext(pool, { workerId: 'w1' });
    await enqueue(pool, tenant, 'critical', { service: 'cache', type: 'memory_pressure' });
    await processNext(pool, { workerId: 'w1' });
    const { rows } = await pool.query(
      `SELECT i.severity, e.details FROM incidents i JOIN incident_events e ON e.incident_id = i.id
       WHERE i.tenant_id = $1 AND e.event_type = 'severity_changed'`, [tenant]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].severity, 'critical');
    assert.deepEqual(rows[0].details, { from: 'info', to: 'critical' });
  });

  it('recovers jobs whose worker died (expired lease) and frees the tenant slot', async () => {
    await enqueue(pool, tenant, 'warning', { service: 'lease' });
    const job = await claimJob(pool, { workerId: 'dead-worker', leaseSeconds: 30 });
    assert.ok(job);
    await pool.query(`UPDATE processing_jobs SET locked_until = now() - interval '1 second' WHERE id = $1`, [job.jobId]);
    assert.equal(await recoverExpiredLeases(pool), 1);
    const { rows } = await pool.query(`SELECT state, locked_by, last_error FROM processing_jobs WHERE id = $1`, [job.jobId]);
    assert.deepEqual(rows[0], { state: 'pending', locked_by: null, last_error: 'lease expired' });
    await inFlightConsistent(pool);

    // The dead worker comes back: it no longer owns the job and must not complete it.
    const reclaimed = await claimJob(pool, { workerId: 'w2' });
    assert.equal(reclaimed?.jobId, job.jobId);
    assert.equal((await processJob(pool, job, { workerId: 'dead-worker' })).kind, 'lost_lease');
    assert.equal((await processJob(pool, reclaimed!, { workerId: 'w2' })).kind, 'completed');
    const att = await pool.query(
      `SELECT count(*)::int AS n FROM incident_events WHERE alert_id = $1 AND event_type = 'alert_attached'`, [job.alertId]);
    assert.equal(att.rows[0].n, 1, 'alert attached exactly once');
    await inFlightConsistent(pool);
  });

  it('retries a failing job with backoff, then marks it dead after max_attempts', async () => {
    const alertId = await enqueue(pool, tenant, 'warning', { service: 'poison' });
    await pool.query(`UPDATE processing_jobs SET max_attempts = 2 WHERE alert_id = $1`, [alertId]);
    // Force a processing failure: the job points at an alert the worker cannot find for this tenant.
    const job = await claimJob(pool, { workerId: 'w1' });
    assert.equal(job?.alertId, alertId);
    const failing = { ...job!, tenantId: job!.tenantId, alertId: '00000000-0000-8000-8000-000000000000' };
    const first = await processJob(pool, failing, { workerId: 'w1' });
    assert.equal(first.kind, 'retry');
    let row = (await pool.query(`SELECT state, attempts, run_after > now() AS delayed, last_error FROM processing_jobs WHERE id = $1`, [job!.jobId])).rows[0];
    assert.deepEqual([row.state, row.attempts, row.delayed], ['pending', 1, true]);
    assert.match(row.last_error, /not found/);

    await pool.query(`UPDATE processing_jobs SET run_after = now() WHERE id = $1`, [job!.jobId]);
    const again = await claimJob(pool, { workerId: 'w1' });
    assert.equal(again?.jobId, job!.jobId);
    const second = await processJob(pool, { ...again!, alertId: failing.alertId }, { workerId: 'w1' });
    assert.equal(second.kind, 'dead');
    row = (await pool.query(`SELECT state, attempts FROM processing_jobs WHERE id = $1`, [job!.jobId])).rows[0];
    assert.deepEqual([row.state, row.attempts], ['dead', 2]);
    // A dead job keeps its alert: nothing is deleted.
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM alerts WHERE id = $1`, [alertId])).rows[0].n, 1);
    await inFlightConsistent(pool);
  });
});

describe('processing worker: concurrent drain of the seed data', () => {
  let pool: Pool;
  before(async () => {
    pool = await resetTestDb();
    await seedDatabase(pool, { apiKeyPepper: TEST_PEPPER, credentialsFile: null });
  });
  after(async () => {
    await pool.end();
  });

  it('8 concurrent workers process all 500 jobs exactly once with correct grouping', async () => {
    const counts = new Map<string, number>();
    await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      for (;;) {
        const out = await processNext(pool, { workerId: `w${i}` });
        if (out.kind === 'idle') break;
        counts.set(out.kind, (counts.get(out.kind) ?? 0) + 1);
      }
    }));
    assert.deepEqual(Object.fromEntries(counts), { completed: 500 });

    const { rows } = await pool.query(`
      SELECT (SELECT count(*) FROM processing_jobs WHERE state = 'completed')::int AS completed,
             (SELECT count(*) FROM processing_jobs WHERE state <> 'completed')::int AS other,
             (SELECT count(*) FROM incident_events WHERE event_type = 'alert_attached')::int AS attached,
             (SELECT count(DISTINCT alert_id) FROM incident_events WHERE event_type = 'alert_attached')::int AS distinct_attached,
             (SELECT count(*) FROM incidents)::int AS incidents,
             (SELECT count(*) FROM (SELECT DISTINCT tenant_id, fingerprint FROM alerts) d)::int AS fingerprints,
             (SELECT sum(alert_count) FROM incidents)::int AS alert_count_sum,
             (SELECT sum(in_flight) FROM tenant_scheduling_state)::int AS in_flight`);
    assert.deepEqual(rows[0], {
      completed: 500, other: 0, attached: 500, distinct_attached: 500,
      incidents: rows[0].fingerprints, fingerprints: rows[0].fingerprints, alert_count_sum: 500, in_flight: 0,
    });
    // Each incident's severity is the most severe of its alerts.
    const sev = await pool.query(`
      SELECT count(*)::int AS bad FROM incidents i
      WHERE severity_priority(i.severity) <> (
        SELECT min(severity_priority(a.severity)) FROM alerts a
        WHERE a.tenant_id = i.tenant_id AND a.fingerprint = i.fingerprint)`);
    assert.equal(sev.rows[0].bad, 0);
  });
});
