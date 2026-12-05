import type { Pool } from 'pg';
import '../src/config'; // loads .env
import { runMigrations } from '../src/db/migrate';
import { createPool } from '../src/db/pool';

export const TEST_PEPPER = 'test-pepper-0123456789abcdef0123456789abcdef';

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set (see .env.example)');
  const dbName = new URL(url).pathname.slice(1);
  // The suite drops the schema; refuse to touch anything that is not clearly a test DB.
  if (!dbName.endsWith('_test') || url === process.env.DATABASE_URL) {
    throw new Error(`Refusing to run tests against database "${dbName}": name must end with _test`);
  }
  return url;
}

/** Fresh, fully migrated schema in the test database. */
export async function resetTestDb(): Promise<Pool> {
  const pool = createPool(testDatabaseUrl(), 5);
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool);
  return pool;
}

/** Runs fn in a transaction that is always rolled back, isolating each test's writes. */
export async function inRollback(pool: Pool, fn: (q: (sql: string, params?: unknown[]) => Promise<any>) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await fn((sql, params) => client.query(sql, params));
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

/** Asserts that the query fails with the given SQLSTATE, using a savepoint so the transaction survives. */
export async function expectSqlError(
  q: (sql: string, params?: unknown[]) => Promise<any>, code: string, sql: string, params: unknown[] = [],
) {
  await q('SAVEPOINT expect_error');
  try {
    await q(sql, params);
  } catch (err) {
    await q('ROLLBACK TO SAVEPOINT expect_error');
    const actual = (err as { code?: string }).code;
    if (actual !== code) throw new Error(`expected SQLSTATE ${code}, got ${actual}: ${(err as Error).message}`);
    return;
  }
  throw new Error(`expected SQLSTATE ${code} but query succeeded: ${sql}`);
}
