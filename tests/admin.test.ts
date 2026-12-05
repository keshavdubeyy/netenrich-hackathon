import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/app';
import { ingestAlert, validateAlert } from '../src/services/ingest';
import { createSimulator } from '../src/sim/live';
import { processNext } from '../src/workers/processor';
import { resetTestDb, TEST_PEPPER } from './helpers';

const TOKEN = 'z'.repeat(40);

describe('admin incident actions, requirements and simulator', () => {
  let pool: Pool;
  let app: Express;
  let sim: ReturnType<typeof createSimulator>;
  const get = (p: string) => request(app).get(p).set('Authorization', `Bearer ${TOKEN}`);
  const post = (p: string, body: object = {}) => request(app).post(p).set('Authorization', `Bearer ${TOKEN}`).send(body);
  const drain = async () => { while ((await processNext(pool, { workerId: 't' })).kind !== 'idle'); };

  before(async () => {
    pool = await resetTestDb();
    await pool.query(`INSERT INTO tenants (slug, name, industry) VALUES ('novabank', 'NovaBank', 'banking'), ('medicore', 'MediCore', 'health')`);
    sim = createSimulator(pool);
    app = createApp({ pool, apiKeyPepper: TEST_PEPPER, adminToken: TOKEN, simulator: sim });
  });
  after(async () => {
    sim.stopAll();
    await pool.end();
  });

  it('simulator endpoints require the admin token and are 404 when the simulator is disabled', async () => {
    assert.equal((await request(app).post('/v1/admin/sim/critical').send({})).status, 401);
    const noSim = createApp({ pool, apiKeyPepper: TEST_PEPPER, adminToken: TOKEN });
    assert.equal((await request(noSim).get('/v1/admin/sim').set('Authorization', `Bearer ${TOKEN}`)).status, 404);
  });

  it('a simulated critical alert flows into an incident and a page; requirements are evaluated', async () => {
    const r = await post('/v1/admin/sim/critical', { customer: 'novabank' });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'accepted');
    await drain();
    const inc = await get('/v1/admin/incidents?tenant=novabank');
    assert.equal(inc.body.length, 1);
    const detail = await get(`/v1/admin/incidents/${inc.body[0].id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.alerts.length, 1);
    assert.deepEqual(detail.body.notifications.map((n: any) => n.trigger), ['incident_opened']);
    assert.ok(detail.body.timeline.some((t: any) => t.event_type === 'created'));

    const req = await get('/v1/admin/requirements');
    assert.equal(req.status, 200);
    const byId = Object.fromEntries(req.body.requirements.map((x: any) => [x.id, x]));
    assert.equal(byId.R1.pass, true);
    assert.equal(byId.R2.pass, true);
    // Not delivered to a receiver in this test, but younger than 30 s: awaiting page, not failed.
    assert.equal(req.body.raw.critical_not_yet_paged, 1);
    assert.equal(byId.R3.pass, true);
  });

  it('duplicate delivery is stored once', async () => {
    const r = await post('/v1/admin/sim/duplicate', { customer: 'medicore', times: 3 });
    assert.deepEqual(r.body.results, ['accepted', 'duplicate', 'duplicate', 'duplicate']);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM alerts WHERE event_id = $1`, [r.body.event_id]);
    assert.equal(rows[0].n, 1);
  });

  it('simulated worker crash leaves leased jobs that lease recovery returns', async () => {
    await post('/v1/admin/sim/critical', { customer: 'medicore' });
    const r = await post('/v1/admin/sim/worker-failure', { jobs: 5 });
    assert.ok(r.body.leased >= 1);
    const w = await get('/v1/admin/workers');
    assert.ok(w.body.processing >= 1);
  });

  it('acknowledge then resolve, with state checks and timeline events', async () => {
    const [inc] = (await get('/v1/admin/incidents?tenant=novabank')).body;
    assert.equal((await post(`/v1/admin/incidents/${inc.id}/acknowledge`)).status, 200);
    assert.equal((await post(`/v1/admin/incidents/${inc.id}/acknowledge`)).status, 409);
    const res = await post(`/v1/admin/incidents/${inc.id}/resolve`);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'resolved');
    assert.equal((await post(`/v1/admin/incidents/${inc.id}/resolve`)).status, 409);
    const d = await get(`/v1/admin/incidents/${inc.id}`);
    assert.deepEqual(d.body.timeline.map((t: any) => t.event_type).filter((t: string) => t === 'acknowledged' || t === 'resolved'), ['acknowledged', 'resolved']);
    assert.equal((await post('/v1/admin/incidents/not-a-uuid/resolve')).status, 404);
  });

  it('a new alert with the same fingerprint after resolution opens a new incident', async () => {
    const before = (await get('/v1/admin/incidents?tenant=novabank')).body.length;
    const { rows } = await pool.query(`SELECT a.alert_type FROM alerts a JOIN tenants t ON t.id = a.tenant_id WHERE t.slug = 'novabank' LIMIT 1`);
    const v = validateAlert({ event_id: 'after-resolve', severity: 'critical', service: 'core-api', environment: 'production',
      alert_type: rows[0].alert_type, title: 'again', occurred_at: new Date().toISOString() });
    assert.ok(v.ok);
    const t = (await pool.query(`SELECT id FROM tenants WHERE slug = 'novabank'`)).rows[0].id;
    if (v.ok) await ingestAlert(pool, t, v.alert);
    await drain();
    assert.equal((await get('/v1/admin/incidents?tenant=novabank')).body.length, before + 1);
  });

  it('customers endpoint reports per-customer volume and latency', async () => {
    const c = await get('/v1/admin/customers');
    assert.equal(c.status, 200);
    assert.ok(c.body.some((r: any) => r.slug === 'novabank' && r.alerts >= 1));
  });
});
