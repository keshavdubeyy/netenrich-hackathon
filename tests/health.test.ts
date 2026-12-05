import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/app';
import { createPool } from '../src/db/pool';
import { resetTestDb, TEST_PEPPER } from './helpers';

describe('health endpoints', () => {
  let pool: Pool;
  before(async () => {
    pool = await resetTestDb();
  });
  after(async () => {
    await pool.end();
  });

  it('GET /health returns 200 without touching the database', async () => {
    const res = await request(createApp({ pool, apiKeyPepper: TEST_PEPPER })).get('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
  });

  it('GET /ready returns 200 when the database is reachable', async () => {
    const res = await request(createApp({ pool, apiKeyPepper: TEST_PEPPER })).get('/ready');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ready');
    assert.equal(res.body.checks.database.ok, true);
  });

  it('GET /ready returns 503 when the database is unreachable, without leaking error details', async () => {
    // Port 1 on localhost: nothing listens there, so the connection is refused.
    const deadPool = createPool('postgres://nobody:nothing@127.0.0.1:1/none', 1);
    try {
      const res = await request(createApp({ pool: deadPool, apiKeyPepper: TEST_PEPPER })).get('/ready');
      assert.equal(res.status, 503);
      assert.equal(res.body.status, 'not_ready');
      assert.equal(res.body.checks.database.ok, false);
      assert.equal(JSON.stringify(res.body).includes('ECONNREFUSED'), false);
    } finally {
      await deadPool.end();
    }
  });

  it('GET /health still returns 200 when the database is down (liveness is independent)', async () => {
    const deadPool = createPool('postgres://nobody:nothing@127.0.0.1:1/none', 1);
    try {
      const res = await request(createApp({ pool: deadPool, apiKeyPepper: TEST_PEPPER })).get('/health');
      assert.equal(res.status, 200);
    } finally {
      await deadPool.end();
    }
  });

  it('unknown routes return a JSON 404', async () => {
    const res = await request(createApp({ pool, apiKeyPepper: TEST_PEPPER })).get('/nope');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'not_found' });
  });
});

describe('dashboard page', () => {
  it('GET / serves the live dashboard with a restrictive CSP and no data without a token', async () => {
    const pool = await resetTestDb();
    try {
      const app = createApp({ pool, apiKeyPepper: TEST_PEPPER, adminToken: 'y'.repeat(40) });
      const res = await request(app).get('/');
      assert.equal(res.status, 200);
      assert.match(res.text, /SignalOps · live/);
      assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
      assert.match(String(res.headers['content-security-policy']), /connect-src 'self'/);
      // The page itself embeds no data; everything is fetched with the admin token.
      assert.equal((await request(app).get('/v1/admin/metrics')).status, 401);
      // Untrusted text is rendered with textContent only.
      assert.doesNotMatch(res.text, /innerHTML/);
    } finally {
      await pool.end();
    }
  });
});
