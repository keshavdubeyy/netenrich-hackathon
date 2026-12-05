import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/app';
import { dispatchBatch } from '../src/notifications/dispatcher';
import { createReceiverApp } from '../src/notifications/receiver';
import { ingestAlert, validateAlert } from '../src/services/ingest';
import type { Severity } from '../src/services/alertModel';
import { claimJob, processNext } from '../src/workers/processor';
import { resetTestDb, TEST_PEPPER } from './helpers';

let seq = 0;
async function send(pool: Pool, tenantId: string, severity: Severity, service = 'api', eventId?: string) {
  const v = validateAlert({
    event_id: eventId ?? `n-${++seq}`, severity, service, environment: 'production', alert_type: 'service_down',
    title: `${service} down`, occurred_at: new Date().toISOString(),
  });
  assert.ok(v.ok);
  return ingestAlert(pool, tenantId, (v as Extract<typeof v, { ok: true }>).alert);
}
async function drain(pool: Pool) {
  while ((await processNext(pool, { workerId: 'w' })).kind !== 'idle');
}
async function tenant(pool: Pool, slug: string, maxInFlight = 8) {
  const { rows } = await pool.query(`INSERT INTO tenants (slug, name, industry) VALUES ($1, $1, 'saas') RETURNING id`, [slug]);
  await pool.query(`UPDATE tenant_scheduling_state SET max_in_flight = $2 WHERE tenant_id = $1`, [rows[0].id, maxInFlight]);
  return rows[0].id as string;
}
const outboxFor = async (pool: Pool, service: string) => (await pool.query(
  `SELECT o.payload->>'trigger' AS trigger, o.payload->>'severity' AS severity
   FROM notification_outbox o JOIN incidents i ON i.id = o.incident_id
   WHERE i.title = $1 ORDER BY o.id`, [`${service} down`])).rows;

describe('critical lane and cross-tenant fairness', () => {
  let pool: Pool;
  before(async () => {
    pool = await resetTestDb();
  });
  after(async () => {
    await pool.end();
  });

  it('critical-lane workers ignore non-critical work', async () => {
    const t = await tenant(pool, 'lane');
    await send(pool, t, 'warning');
    await send(pool, t, 'info');
    assert.equal(await claimJob(pool, { workerId: 'c', lane: 'critical' }), null);
    await drain(pool);
  });

  it('a NovaBank critical is served within two claims despite a CloudGrid critical burst', async () => {
    const cloudgrid = await tenant(pool, 'cloudgrid-x', 100);
    const novabank = await tenant(pool, 'novabank-x');
    for (let i = 0; i < 40; i++) await send(pool, cloudgrid, 'critical', `burst-${i % 4}`);
    const nova = await send(pool, novabank, 'critical', 'payments');
    const first = await claimJob(pool, { workerId: 'c1', lane: 'critical' });
    const second = await claimJob(pool, { workerId: 'c2', lane: 'critical' });
    assert.ok([first?.alertId, second?.alertId].includes(nova.alertId));
    await pool.query(`UPDATE processing_jobs SET state = 'pending', locked_by = NULL, locked_until = NULL WHERE state = 'processing'`);
    await pool.query(`UPDATE tenant_scheduling_state SET in_flight = 0`);
    await drain(pool);
  });
});

describe('notification generation', () => {
  let pool: Pool;
  let t: string;
  before(async () => {
    pool = await resetTestDb();
    t = await tenant(pool, 'notify');
  });
  after(async () => {
    await pool.end();
  });

  it('notifies once when a critical incident opens; repeats on the same incident are suppressed', async () => {
    for (let i = 0; i < 12; i++) await send(pool, t, 'critical', 'checkout');
    await drain(pool);
    assert.deepEqual(await outboxFor(pool, 'checkout'), [{ trigger: 'incident_opened', severity: 'critical' }]);
    const inc = await pool.query(`SELECT alert_count FROM incidents WHERE title = 'checkout down'`);
    assert.equal(inc.rows[0].alert_count, 12);
  });

  it('info incidents do not notify; escalation to warning and then critical notifies once each', async () => {
    await send(pool, t, 'info', 'search');
    await drain(pool);
    assert.deepEqual(await outboxFor(pool, 'search'), []);
    await send(pool, t, 'warning', 'search');
    await send(pool, t, 'warning', 'search');
    await drain(pool);
    await send(pool, t, 'critical', 'search');
    await send(pool, t, 'info', 'search');
    await drain(pool);
    assert.deepEqual(await outboxFor(pool, 'search'), [
      { trigger: 'severity_escalated', severity: 'warning' },
      { trigger: 'severity_escalated', severity: 'critical' },
    ]);
  });

  it('duplicate submissions do not inflate alert, incident or notification counts', async () => {
    const r1 = await send(pool, t, 'critical', 'ledger', 'dup-evt');
    const r2 = await send(pool, t, 'critical', 'ledger', 'dup-evt');
    const r3 = await send(pool, t, 'critical', 'ledger', 'dup-evt');
    assert.deepEqual([r1.status, r2.status, r3.status], ['accepted', 'duplicate', 'duplicate']);
    await drain(pool);
    const { rows } = await pool.query(`SELECT alert_count FROM incidents WHERE title = 'ledger down'`);
    assert.deepEqual(rows.map((r) => r.alert_count), [1]);
    assert.equal((await outboxFor(pool, 'ledger')).length, 1);
  });
});

describe('notification delivery to the local receiver', () => {
  let pool: Pool;
  let server: Server;
  let url: string;
  before(async () => {
    pool = await resetTestDb();
    server = createReceiverApp(pool).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/notify`;
    const t = await tenant(pool, 'deliver');
    await send(pool, t, 'critical', 'pager');
    await send(pool, t, 'warning', 'disk');
    await drain(pool);
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  it('a failing endpoint leaves the notification pending with the error recorded, then dead after max attempts', async () => {
    const res = await dispatchBatch(pool, { webhookUrl: 'http://127.0.0.1:1/nothing', maxAttempts: 2 });
    assert.equal(res.failed, 2);
    let rows = (await pool.query(`SELECT state, attempts, last_error FROM notification_outbox ORDER BY id`)).rows;
    assert.ok(rows.every((r) => r.state === 'pending' && r.attempts === 1 && r.last_error));
    await pool.query(`UPDATE notification_outbox SET next_attempt_at = now()`);
    // Second failure with maxAttempts 2 -> dead (retained), then revive for the delivery test.
    await dispatchBatch(pool, { webhookUrl: 'http://127.0.0.1:1/nothing', maxAttempts: 2 });
    rows = (await pool.query(`SELECT state FROM notification_outbox`)).rows;
    assert.ok(rows.every((r) => r.state === 'dead'));
    await pool.query(`UPDATE notification_outbox SET state = 'pending', next_attempt_at = now(), attempts = 0`);
  });

  it('delivers critical first, records receiver timestamps, and measures ingest-to-delivery latency', async () => {
    const res = await dispatchBatch(pool, { webhookUrl: url });
    assert.equal(res.sent, 2);
    const { rows } = await pool.query(`
      SELECT o.state, o.payload->>'severity' AS severity, r.delivery_count,
             extract(epoch FROM r.received_at - a.received_at) * 1000 AS latency_ms
      FROM notification_outbox o JOIN notification_receipts r ON r.outbox_id = o.id JOIN alerts a ON a.id = o.alert_id
      ORDER BY o.priority`);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => [r.state, r.severity, r.delivery_count]), [['sent', 'critical', 1], ['sent', 'warning', 1]]);
    for (const r of rows) assert.ok(Number(r.latency_ms) > 0);
  });

  it('a redelivery (at-least-once) is counted by the receiver, not recorded as a new notification', async () => {
    const { rows } = await pool.query(`SELECT id, tenant_id FROM notification_outbox ORDER BY id LIMIT 1`);
    const again = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outbox_id: Number(rows[0].id), tenant_id: rows[0].tenant_id }) });
    assert.equal(again.status, 200);
    const r = await pool.query(`SELECT count(*)::int AS n, max(delivery_count)::int AS max FROM notification_receipts`);
    assert.deepEqual(r.rows[0], { n: 2, max: 2 });
  });

  it('admin read APIs require the admin token and report live numbers', async () => {
    const token = 'x'.repeat(40);
    const app = createApp({ pool, apiKeyPepper: TEST_PEPPER, adminToken: token });
    assert.equal((await request(app).get('/v1/admin/metrics')).status, 401);
    assert.equal((await request(app).get('/v1/admin/metrics').set('Authorization', 'Bearer wrong')).status, 401);
    assert.equal((await request(createApp({ pool, apiKeyPepper: TEST_PEPPER })).get('/v1/admin/metrics')).status, 503);
    const get = (path: string) => request(app).get(path).set('Authorization', `Bearer ${token}`);

    const m = await get('/v1/admin/metrics');
    assert.equal(m.status, 200);
    assert.equal(m.body.alerts_total, 2);
    assert.equal(m.body.reconciliation.balanced, true);
    assert.equal(m.body.reconciliation.completed, 2);
    assert.equal(m.body.notifications_received, 2);
    assert.equal(m.body.notification_redeliveries, 1);

    const inc = await get('/v1/admin/incidents?tenant=deliver');
    assert.equal(inc.body.length, 2);
    assert.ok(inc.body.every((i: any) => i.notifications === 1));

    const n = await get('/v1/admin/notifications');
    assert.equal(n.body.length, 2);
    assert.ok(n.body.every((x: any) => x.delivered_at && x.ingest_to_delivery_ms > 0));

    const lat = await get('/v1/admin/latency');
    assert.deepEqual(lat.body.notification.map((r: any) => [r.severity, r.n]), [['critical', 1], ['warning', 1]]);
    assert.deepEqual(lat.body.processing.map((r: any) => r.severity), ['critical', 'warning']);
    assert.equal((await get('/v1/admin/latency?since=garbage')).status, 422);

    const q = await get('/v1/admin/queue');
    assert.equal(q.status, 200);
    assert.deepEqual(q.body, []); // nothing pending
  });
});
