import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { requireApiKey } from '../src/middleware/auth';
import { verifyApiKey } from '../src/services/apiKeys';
import { generateDataset } from '../src/seed/generate';
import { credentialsFileFor, seedDatabase, type SeedSummary } from '../src/seed/seed';
import { resetTestDb, testDatabaseUrl, TEST_PEPPER } from './helpers';

const DEMO = ['NovaBank', 'SwiftCart', 'MediCore', 'CloudGrid', 'TransLink'];

describe('seed data', () => {
  let pool: Pool;
  let first: SeedSummary;

  before(async () => {
    pool = await resetTestDb();
    first = await seedDatabase(pool, { apiKeyPepper: TEST_PEPPER, credentialsFile: null });
  });
  after(async () => {
    await pool.end();
  });

  it('generates byte-identical data on every run', () => {
    const digest = () => createHash('sha256').update(JSON.stringify(generateDataset())).digest('hex');
    assert.equal(digest(), digest());
  });

  it('inserts 500 tenants, 500 alerts and 500 pending jobs', async () => {
    assert.equal(first.tenantsInserted, 500);
    assert.equal(first.alertsInserted, 500);
    assert.equal(first.jobsInserted, 500);
    const { rows } = await pool.query(`
      SELECT (SELECT count(*) FROM tenants)::int AS tenants,
             (SELECT count(*) FROM alerts)::int AS alerts,
             (SELECT count(*) FROM processing_jobs WHERE state = 'pending')::int AS pending_jobs,
             (SELECT count(*) FROM tenant_scheduling_state)::int AS scheduling`);
    assert.deepEqual(rows[0], { tenants: 500, alerts: 500, pending_jobs: 500, scheduling: 500 });
  });

  it('includes the five demo customers with alerts', async () => {
    const { rows } = await pool.query(
      `SELECT t.name, count(a.id)::int AS n FROM tenants t LEFT JOIN alerts a ON a.tenant_id = t.id
       WHERE t.name = ANY($1) GROUP BY t.name`, [DEMO]);
    assert.equal(rows.length, 5);
    for (const r of rows) assert.ok(r.n >= 20, `${r.name} should have demo alerts`);
  });

  it('covers all severities and contains recurring failure signatures', async () => {
    const sev = await pool.query(`SELECT DISTINCT severity FROM alerts ORDER BY 1`);
    assert.deepEqual(sev.rows.map((r) => r.severity), ['critical', 'info', 'warning']);
    const rec = await pool.query(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM alerts GROUP BY tenant_id, fingerprint HAVING count(*) >= 8) s`);
    assert.ok(rec.rows[0].n >= 8, 'expected recurring signatures');
  });

  it('every alert has exactly one job whose priority matches its severity', async () => {
    const { rows } = await pool.query(`
      SELECT count(*)::int AS bad FROM alerts a
      LEFT JOIN processing_jobs j ON j.alert_id = a.id
      WHERE j.id IS NULL OR j.tenant_id <> a.tenant_id
         OR j.priority <> CASE a.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END`);
    assert.equal(rows[0].bad, 0);
  });

  it('stores the original payload with an event_id matching the column', async () => {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS bad FROM alerts WHERE payload->>'event_id' <> event_id OR payload->>'severity' <> severity`);
    assert.equal(rows[0].bad, 0);
  });

  it('is safe to rerun: inserts nothing and issues no new keys', async () => {
    const again = await seedDatabase(pool, { apiKeyPepper: TEST_PEPPER, credentialsFile: null });
    assert.equal(again.tenantsInserted, 0);
    assert.equal(again.alertsInserted, 0);
    assert.equal(again.jobsInserted, 0);
    assert.equal(again.apiKeysIssued, 0);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM alerts`);
    assert.equal(rows[0].n, 500);
  });

  it('stores only hashed API keys that verify against the correct plaintext', async () => {
    assert.equal(first.apiKeysIssued, 500);
    const sample = first.issuedKeys.find((k) => k.tenantSlug === 'novabank')!;
    const stored = await pool.query(`SELECT count(*)::int AS n FROM api_keys WHERE key_hash = $1 OR key_prefix = $1`, [sample.apiKey]);
    assert.equal(stored.rows[0].n, 0, 'plaintext must never be stored');

    const auth = await verifyApiKey(pool, sample.apiKey, TEST_PEPPER);
    const novabank = await pool.query(`SELECT id FROM tenants WHERE slug = 'novabank'`);
    assert.equal(auth?.tenantId, novabank.rows[0].id);

    const tampered = sample.apiKey.slice(0, -1) + (sample.apiKey.endsWith('A') ? 'B' : 'A');
    assert.equal(await verifyApiKey(pool, tampered, TEST_PEPPER), null);
    assert.equal(await verifyApiKey(pool, sample.apiKey, 'wrong-pepper-wrong-pepper-wrong-pepper'), null);
    assert.equal(await verifyApiKey(pool, 'not-a-key', TEST_PEPPER), null);
  });

  it('auth middleware resolves the tenant from the key and rejects bad keys', async () => {
    const app = express();
    app.get('/whoami', requireApiKey(pool, TEST_PEPPER), (req, res) => {
      res.json({ tenantId: req.tenant?.tenantId });
    });
    const key = first.issuedKeys.find((k) => k.tenantSlug === 'swiftcart')!.apiKey;
    const ok = await request(app).get('/whoami').set('Authorization', `Bearer ${key}`);
    assert.equal(ok.status, 200);
    assert.ok(ok.body.tenantId);
    assert.equal((await request(app).get('/whoami')).status, 401);
    assert.equal((await request(app).get('/whoami').set('Authorization', 'Bearer so_000000000000_bad')).status, 401);
  });

  it('--rotate-keys revokes old keys so they stop working', async () => {
    const old = first.issuedKeys.find((k) => k.tenantSlug === 'medicore')!.apiKey;
    const rotated = await seedDatabase(pool, { apiKeyPepper: TEST_PEPPER, credentialsFile: null, rotateKeys: true });
    assert.equal(rotated.apiKeysRevoked, 500);
    assert.equal(rotated.apiKeysIssued, 500);
    assert.equal(await verifyApiKey(pool, old, TEST_PEPPER), null);
    const fresh = rotated.issuedKeys.find((k) => k.tenantSlug === 'medicore')!.apiKey;
    assert.ok(await verifyApiKey(pool, fresh, TEST_PEPPER));
  });
});

describe('demo credential files', () => {
  it('uses a separate file per database', () => {
    const dev = credentialsFileFor('postgres://u:p@localhost:5432/signalops', '/x');
    const test = credentialsFileFor('postgres://u:p@localhost:5432/signalops_test', '/x');
    assert.equal(dev, path.join('/x', 'demo-api-keys.signalops.json'));
    assert.equal(test, path.join('/x', 'demo-api-keys.signalops_test.json'));
    assert.notEqual(dev, test);
    assert.equal(credentialsFileFor('postgres://h/we%2Fird..name', '/x'), path.join('/x', 'demo-api-keys.we_ird__name.json'));
    assert.throws(() => credentialsFileFor('postgres://localhost:5432/', '/x'));
  });

  it('seeding the test database leaves the development credentials file untouched', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'signalops-creds-'));
    const pool = await resetTestDb();
    try {
      const devFile = credentialsFileFor('postgres://u:p@localhost:5432/signalops', dir);
      const devContent = JSON.stringify({ novabank: 'so_dev_key_must_survive' }) + '\n';
      await writeFile(devFile, devContent);

      const testFile = credentialsFileFor(testDatabaseUrl(), dir);
      const summary = await seedDatabase(pool, { apiKeyPepper: TEST_PEPPER, credentialsFile: testFile });
      assert.equal(summary.apiKeysIssued, 500);

      assert.equal(await readFile(devFile, 'utf8'), devContent);
      const written = JSON.parse(await readFile(testFile, 'utf8'));
      assert.equal(Object.keys(written).length, 500);
      assert.ok(await verifyApiKey(pool, written.novabank, TEST_PEPPER));
    } finally {
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
