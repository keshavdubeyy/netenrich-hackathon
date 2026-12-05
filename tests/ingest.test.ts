import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/app';
import { seedDatabase } from '../src/seed/seed';
import { ingestAlert, validateAlert } from '../src/services/ingest';
import { resetTestDb, TEST_PEPPER } from './helpers';

function body(overrides: Record<string, unknown> = {}) {
  return {
    event_id: 'evt-ingest-1',
    severity: 'critical',
    service: 'payments-api',
    environment: 'production',
    region: 'eu-west-1',
    alert_type: 'error_rate_spike',
    title: 'payments-api error rate above 5%',
    occurred_at: '2026-12-01T10:00:00Z',
    metric: { name: 'error_rate', value: 7.5 },
    ...overrides,
  };
}

describe('POST /v1/alerts', () => {
  let pool: Pool;
  let app: Express;
  let keyA: string;
  let keyB: string;
  let tenantA: string;
  let tenantB: string;

  before(async () => {
    pool = await resetTestDb();
    const seeded = await seedDatabase(pool, { apiKeyPepper: TEST_PEPPER, credentialsFile: null });
    keyA = seeded.issuedKeys.find((k) => k.tenantSlug === 'novabank')!.apiKey;
    keyB = seeded.issuedKeys.find((k) => k.tenantSlug === 'swiftcart')!.apiKey;
    const { rows } = await pool.query(`SELECT slug, id FROM tenants WHERE slug IN ('novabank', 'swiftcart')`);
    tenantA = rows.find((r) => r.slug === 'novabank').id;
    tenantB = rows.find((r) => r.slug === 'swiftcart').id;
    app = createApp({ pool, apiKeyPepper: TEST_PEPPER });
  });
  after(async () => {
    await pool.end();
  });

  const post = (key: string | null, payload: unknown) => {
    const r = request(app).post('/v1/alerts');
    if (key) r.set('Authorization', `Bearer ${key}`);
    return r.send(payload as object);
  };

  it('requires a valid API key', async () => {
    assert.equal((await post(null, body())).status, 401);
    assert.equal((await post('so_000000000000_' + 'a'.repeat(43), body())).status, 401);
  });

  it('accepts an alert: stores the payload verbatim and a pending job with matching priority (202)', async () => {
    const res = await post(keyA, body());
    assert.equal(res.status, 202);
    assert.equal(res.body.status, 'accepted');
    const { rows } = await pool.query(
      `SELECT a.tenant_id, a.event_id, a.severity, a.payload, j.state, j.priority
       FROM alerts a JOIN processing_jobs j ON j.alert_id = a.id WHERE a.id = $1`, [res.body.alert_id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tenant_id, tenantA);
    assert.deepEqual(rows[0].payload, body());
    assert.equal(rows[0].payload.event_id, rows[0].event_id);
    assert.equal(rows[0].state, 'pending');
    assert.equal(rows[0].priority, 0);
  });

  it('a retry of the same event is a duplicate: same alert, no new job (200)', async () => {
    const first = await post(keyA, body({ event_id: 'evt-retry' }));
    const again = await post(keyA, body({ event_id: 'evt-retry', title: 'resent' }));
    assert.equal(first.status, 202);
    assert.equal(again.status, 200);
    assert.equal(again.body.status, 'duplicate');
    assert.equal(again.body.alert_id, first.body.alert_id);
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM alerts WHERE tenant_id = $1 AND event_id = 'evt-retry')::int AS alerts,
              (SELECT count(*) FROM processing_jobs WHERE alert_id = $2)::int AS jobs,
              (SELECT payload->>'title' FROM alerts WHERE id = $2) AS title`, [tenantA, first.body.alert_id]);
    assert.deepEqual(rows[0], { alerts: 1, jobs: 1, title: body().title });
  });

  it('concurrent duplicates produce exactly one alert and one job', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => post(keyA, body({ event_id: 'evt-race' }))));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 202]);
    assert.equal(new Set(results.map((r) => r.body.alert_id)).size, 1);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id
       WHERE a.tenant_id = $1 AND a.event_id = 'evt-race'`, [tenantA]);
    assert.equal(rows[0].n, 1);
  });

  it('the same event_id from another tenant is a separate alert', async () => {
    const a = await post(keyA, body({ event_id: 'evt-shared' }));
    const b = await post(keyB, body({ event_id: 'evt-shared' }));
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    assert.notEqual(a.body.alert_id, b.body.alert_id);
  });

  it('takes the tenant from the API key, never from the body', async () => {
    const res = await post(keyB, body({ event_id: 'evt-spoof', tenant_id: tenantA }));
    assert.equal(res.status, 202);
    const { rows } = await pool.query(`SELECT tenant_id FROM alerts WHERE id = $1`, [res.body.alert_id]);
    assert.equal(rows[0].tenant_id, tenantB);
  });

  it('rejects invalid severity and missing or malformed fields (422) without storing anything', async () => {
    const before = await pool.query(`SELECT count(*)::int AS n FROM alerts`);
    const cases: unknown[] = [
      body({ event_id: 'bad-1', severity: 'urgent' }),
      body({ event_id: 'bad-2', severity: 'CRITICAL' }),
      body({ event_id: 'bad-3', occurred_at: 'yesterday' }),
      body({ event_id: 'bad-4', service: '' }),
      body({ event_id: 'x'.repeat(201) }),
      body({ event_id: 12345 }),
      { ...body({ event_id: 'bad-5' }), title: undefined },
      [body({ event_id: 'bad-6' })],
    ];
    for (const c of cases) {
      const res = await post(keyA, c);
      assert.equal(res.status, 422, JSON.stringify(c).slice(0, 80));
      assert.equal(res.body.error, 'validation_failed');
      assert.ok(res.body.details.length > 0);
    }
    const afterCount = await pool.query(`SELECT count(*)::int AS n FROM alerts`);
    assert.equal(afterCount.rows[0].n, before.rows[0].n);
  });

  it('rejects payloads PostgreSQL cannot store with 422, not 500', async () => {
    const res = await post(keyA, body({ event_id: 'evt-nul', title: 'bad \u0000 byte' }));
    assert.equal(res.status, 422);
  });

  it('ingestAlert refuses an alert whose payload.event_id differs from event_id', async () => {
    const v = validateAlert(body({ event_id: 'evt-consistent' }));
    assert.ok(v.ok);
    if (!v.ok) return;
    const tampered = { ...v.alert, eventId: 'evt-different' };
    await assert.rejects(ingestAlert(pool, tenantA, tampered), (err: { status?: number }) => err.status === 422);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM alerts WHERE event_id IN ('evt-consistent', 'evt-different')`);
    assert.equal(rows[0].n, 0);
  });

  it('rejects malformed JSON with 400', async () => {
    const res = await request(app).post('/v1/alerts').set('Authorization', `Bearer ${keyA}`)
      .set('Content-Type', 'application/json').send('{"event_id":');
    assert.equal(res.status, 400);
  });
});

describe('POST /v1/alerts/batch', () => {
  let pool: Pool;
  let app: Express;
  let key: string;
  let otherKey: string;
  before(async () => {
    pool = await resetTestDb();
    const seeded = await seedDatabase(pool, { apiKeyPepper: TEST_PEPPER, credentialsFile: null });
    key = seeded.issuedKeys.find((k) => k.tenantSlug === 'cloudgrid')!.apiKey;
    otherKey = seeded.issuedKeys.find((k) => k.tenantSlug === 'translink')!.apiKey;
    app = createApp({ pool, apiKeyPepper: TEST_PEPPER });
  });
  after(async () => {
    await pool.end();
  });
  const batch = (k: string | null, alerts: unknown) => {
    const r = request(app).post('/v1/alerts/batch');
    if (k) r.set('Authorization', `Bearer ${k}`);
    return r.send({ alerts } as object);
  };
  const counts = async () => (await pool.query(
    `SELECT (SELECT count(*) FROM alerts)::int AS alerts, (SELECT count(*) FROM processing_jobs)::int AS jobs`)).rows[0];

  it('requires a valid API key', async () => {
    assert.equal((await batch(null, [body()])).status, 401);
  });

  it('stores a full 500-alert batch with one job each, priority matching severity', async () => {
    const sevs = ['critical', 'warning', 'info'];
    const alerts = Array.from({ length: 500 }, (_, i) => body({ event_id: `b-${i}`, severity: sevs[i % 3] }));
    const res = await batch(key, alerts);
    assert.equal(res.status, 202);
    assert.equal(res.body.accepted, 500);
    assert.equal(res.body.duplicates, 0);
    assert.deepEqual(res.body.results.map((r: any) => r.index), alerts.map((_, i) => i));
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n,
              count(*) FILTER (WHERE j.priority = severity_priority(a.severity))::int AS ok
       FROM alerts a JOIN processing_jobs j ON j.alert_id = a.id WHERE a.event_id LIKE 'b-%'`);
    assert.deepEqual(rows[0], { n: 500, ok: 500 });
  });

  it('resending a batch creates nothing; repeats inside one batch are duplicates of the first', async () => {
    const before = await counts();
    const res = await batch(key, [body({ event_id: 'b-1' }), body({ event_id: 'b-new' }), body({ event_id: 'b-new' })]);
    assert.equal(res.status, 202);
    assert.deepEqual(res.body.results.map((r: any) => r.status), ['duplicate', 'accepted', 'duplicate']);
    assert.equal(res.body.results[1].alert_id, res.body.results[2].alert_id);
    const after = await counts();
    assert.deepEqual(after, { alerts: before.alerts + 1, jobs: before.jobs + 1 });
    const again = await batch(key, [body({ event_id: 'b-new' })]);
    assert.equal(again.status, 200);
    assert.equal(again.body.accepted, 0);
  });

  it('one invalid item rejects the whole batch and stores nothing (all-or-nothing)', async () => {
    const before = await counts();
    const res = await batch(key, [body({ event_id: 'ok-1' }), body({ event_id: 'bad', severity: 'urgent' }), body({ event_id: 'ok-2' })]);
    assert.equal(res.status, 422);
    assert.deepEqual(res.body.items.map((i: any) => i.index), [1]);
    assert.deepEqual(await counts(), before);
  });

  it('a database failure mid-batch rolls back every alert and job in it', async () => {
    const before = await counts();
    const res = await batch(key, [body({ event_id: 'atomic-1' }), body({ event_id: 'atomic-2', title: 'nul \u0000' })]);
    assert.equal(res.status, 422);
    assert.deepEqual(await counts(), before);
  });

  it('rejects empty, oversized and non-array batches', async () => {
    assert.equal((await batch(key, [])).status, 422);
    assert.equal((await batch(key, 'nope')).status, 422);
    assert.equal((await batch(key, Array.from({ length: 501 }, (_, i) => body({ event_id: `o-${i}` })))).status, 422);
  });

  it('tenants are isolated: the same event_ids from another tenant are new alerts', async () => {
    const res = await batch(otherKey, [body({ event_id: 'b-1' }), body({ event_id: 'b-2' })]);
    assert.equal(res.status, 202);
    assert.equal(res.body.accepted, 2);
  });

  it('concurrent overlapping batches store each event exactly once without deadlock', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `c-${i}`);
    const shuffled = (seed: number) => [...ids].sort((a, b) => ((a.charCodeAt(2) * seed) % 7) - ((b.charCodeAt(2) * seed) % 7));
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map((s) => batch(key, shuffled(s).map((e) => body({ event_id: e })))));
    for (const r of results) assert.ok([200, 202].includes(r.status), String(r.status));
    assert.equal(results.reduce((n, r) => n + r.body.accepted, 0), 50);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS alerts, count(j.id)::int AS jobs FROM alerts a LEFT JOIN processing_jobs j ON j.alert_id = a.id
       WHERE a.event_id LIKE 'c-%'`);
    assert.deepEqual(rows[0], { alerts: 50, jobs: 50 });
  });
});

describe('validateAlert: event_id always comes from the payload', () => {
  it('uses payload.event_id as the stored event_id', () => {
    const r = validateAlert(body({ event_id: 'from-payload' }));
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.alert.eventId, 'from-payload');
      assert.equal(r.alert.payload.event_id, r.alert.eventId);
    }
  });
});
