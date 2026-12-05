// Idempotent seed: safe to rerun. Everything except API keys is deterministic.
//
//   npm run seed                  # insert anything missing; never duplicates
//   npm run seed -- --rotate-keys # revoke seeded demo keys and issue new ones
//
// Demo API keys are random (credentials must not be derivable from source code).
// Only their HMAC hash is stored in the database; plaintext is written once to
// .local/demo-api-keys.<database>.json (gitignored, mode 0600). One file per database,
// so seeding a test or scratch database can never overwrite development credentials.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { createPool, withTransaction } from '../db/pool';
import { loadConfig } from '../config';
import { generateApiKey } from '../services/apiKeys';
import { generateDataset } from './generate';

const SEED_KEY_NAME = 'seed-demo-key';
const CREDENTIALS_DIR = path.resolve(__dirname, '../../.local');

/** Credentials file for one database, e.g. .local/demo-api-keys.signalops.json */
export function credentialsFileFor(databaseUrl: string, dir = CREDENTIALS_DIR): string {
  const dbName = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  if (!dbName) throw new Error('DATABASE_URL must name a database');
  return path.join(dir, `demo-api-keys.${dbName.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

export interface SeedOptions {
  apiKeyPepper: string;
  /** Where to write newly issued plaintext keys. null = do not write (tests). */
  credentialsFile: string | null;
  rotateKeys?: boolean;
}

export interface SeedSummary {
  tenantsInserted: number;
  alertsInserted: number;
  jobsInserted: number;
  schedulingRowsInserted: number;
  apiKeysIssued: number;
  apiKeysRevoked: number;
  issuedKeys: Array<{ tenantSlug: string; apiKey: string }>;
}

export async function seedDatabase(pool: Pool, opts: SeedOptions): Promise<SeedSummary> {
  const { tenants, alerts } = generateDataset();

  const summary = await withTransaction(pool, async (client) => {
    // Serialise concurrent seed runs.
    await client.query('SELECT pg_advisory_xact_lock(727002)');

    const t = await client.query(
      `INSERT INTO tenants (id, slug, name, industry, plan, ingest_rate_per_minute)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[])
       ON CONFLICT (id) DO NOTHING`,
      [
        tenants.map((x) => x.id), tenants.map((x) => x.slug), tenants.map((x) => x.name),
        tenants.map((x) => x.industry), tenants.map((x) => x.plan), tenants.map((x) => x.ingestRatePerMinute),
      ],
    );

    const s = await client.query(
      `INSERT INTO tenant_scheduling_state (tenant_id, max_in_flight)
       SELECT * FROM unnest($1::uuid[], $2::int[])
       ON CONFLICT (tenant_id) DO NOTHING`,
      [tenants.map((x) => x.id), tenants.map((x) => (x.plan === 'enterprise' ? 8 : 4))],
    );

    // Alerts are immutable: existing rows are left untouched on rerun.
    const a = await client.query(
      `INSERT INTO alerts (id, tenant_id, event_id, severity, fingerprint, service, environment,
                           region, alert_type, title, payload, occurred_at, received_at)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[],
                            $7::text[], $8::text[], $9::text[], $10::text[], $11::jsonb[],
                            $12::timestamptz[], $13::timestamptz[])
       ON CONFLICT (tenant_id, event_id) DO NOTHING`,
      [
        alerts.map((x) => x.id), alerts.map((x) => x.tenantId), alerts.map((x) => x.eventId),
        alerts.map((x) => x.severity), alerts.map((x) => x.fingerprint), alerts.map((x) => x.service),
        alerts.map((x) => x.environment), alerts.map((x) => x.region), alerts.map((x) => x.alertType),
        alerts.map((x) => x.title), alerts.map((x) => JSON.stringify(x.payload)),
        alerts.map((x) => x.occurredAt), alerts.map((x) => x.receivedAt),
      ],
    );

    // One pending job per seeded alert, created in the same transaction as the alert.
    // Jobs that already exist (possibly processed by a later phase) are not reset.
    const j = await client.query(
      `INSERT INTO processing_jobs (tenant_id, alert_id, priority, state, run_after, created_at, updated_at)
       SELECT a.tenant_id, a.id, v.priority, 'pending', a.received_at, a.received_at, a.received_at
       FROM unnest($1::uuid[], $2::smallint[]) AS v(alert_id, priority)
       JOIN alerts a ON a.id = v.alert_id
       ON CONFLICT (alert_id) DO NOTHING`,
      [alerts.map((x) => x.id), alerts.map((x) => x.priority)],
    );

    const keys = await seedApiKeys(client, tenants.map((x) => ({ id: x.id, slug: x.slug })), opts);

    return {
      tenantsInserted: t.rowCount ?? 0,
      schedulingRowsInserted: s.rowCount ?? 0,
      alertsInserted: a.rowCount ?? 0,
      jobsInserted: j.rowCount ?? 0,
      ...keys,
    };
  });

  // Written only after the transaction commits, so the file never lists keys that do not exist.
  if (opts.credentialsFile && summary.issuedKeys.length > 0) {
    await writeCredentials(opts.credentialsFile, summary.issuedKeys, opts.rotateKeys ?? false);
  }
  return summary;
}

async function seedApiKeys(
  client: PoolClient,
  tenants: Array<{ id: string; slug: string }>,
  opts: SeedOptions,
): Promise<Pick<SeedSummary, 'apiKeysIssued' | 'apiKeysRevoked' | 'issuedKeys'>> {
  let apiKeysRevoked = 0;
  if (opts.rotateKeys) {
    const r = await client.query(
      `UPDATE api_keys SET revoked_at = now()
       WHERE name = $1 AND revoked_at IS NULL AND tenant_id = ANY($2::uuid[])`,
      [SEED_KEY_NAME, tenants.map((t) => t.id)],
    );
    apiKeysRevoked = r.rowCount ?? 0;
  }

  const { rows } = await client.query<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id FROM api_keys WHERE name = $1 AND revoked_at IS NULL`,
    [SEED_KEY_NAME],
  );
  const hasKey = new Set(rows.map((r) => r.tenant_id));
  const missing = tenants.filter((t) => !hasKey.has(t.id));
  const issued = missing.map((t) => ({ tenant: t, key: generateApiKey(opts.apiKeyPepper) }));

  if (issued.length > 0) {
    await client.query(
      `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash)
       SELECT tenant_id, $1, key_prefix, key_hash
       FROM unnest($2::uuid[], $3::text[], $4::text[]) AS v(tenant_id, key_prefix, key_hash)`,
      [SEED_KEY_NAME, issued.map((i) => i.tenant.id), issued.map((i) => i.key.prefix), issued.map((i) => i.key.hash)],
    );
  }
  return {
    apiKeysIssued: issued.length,
    apiKeysRevoked,
    issuedKeys: issued.map((i) => ({ tenantSlug: i.tenant.slug, apiKey: i.key.plaintext })),
  };
}

async function writeCredentials(file: string, issued: SeedSummary['issuedKeys'], replace: boolean) {
  let existing: Record<string, string> = {};
  if (!replace) {
    try {
      existing = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    } catch {
      existing = {};
    }
  }
  for (const { tenantSlug, apiKey } of issued) existing[tenantSlug] = apiKey;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(existing, null, 2) + '\n', { mode: 0o600 });
}

if (require.main === module) {
  void (async () => {
    const config = loadConfig();
    const pool = createPool(config.databaseUrl, 2);
    const credentialsFile = credentialsFileFor(config.databaseUrl);
    try {
      const summary = await seedDatabase(pool, {
        apiKeyPepper: config.apiKeyPepper,
        credentialsFile,
        rotateKeys: process.argv.includes('--rotate-keys'),
      });
      const { issuedKeys, ...counts } = summary;
      console.log('seed complete:', JSON.stringify(counts));
      if (issuedKeys.length > 0) {
        console.log(`plaintext for ${issuedKeys.length} new demo API keys written to ${path.relative(process.cwd(), credentialsFile)} (gitignored)`);
      }
    } catch (err) {
      console.error('seed failed:', (err as Error).message);
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  })();
}
