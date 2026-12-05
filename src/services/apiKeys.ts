// API key format: so_<12 hex prefix>_<43 char base64url secret>  (~256 bits of entropy)
//
// Storage: key_prefix (public, indexed lookup) + HMAC-SHA256(pepper, full key).
// Why HMAC-SHA256 and not bcrypt/argon2: keys are 256-bit random values, so brute force
// is infeasible regardless of hash speed; slow hashes are for low-entropy passwords and
// would add ~50-100ms CPU per request during a 667 req/s burst. The server-side pepper
// means a leaked database alone is not enough to verify guesses.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

const KEY_PATTERN = /^so_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;

export interface GeneratedApiKey {
  plaintext: string;
  prefix: string;
  hash: string;
}

export function hashApiKey(plaintext: string, pepper: string): string {
  return createHmac('sha256', pepper).update(plaintext).digest('hex');
}

export function generateApiKey(pepper: string): GeneratedApiKey {
  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const plaintext = `so_${prefix}_${secret}`;
  return { plaintext, prefix, hash: hashApiKey(plaintext, pepper) };
}

export function parseApiKey(plaintext: string): { prefix: string } | null {
  const match = KEY_PATTERN.exec(plaintext);
  return match ? { prefix: match[1]! } : null;
}

export interface AuthenticatedTenant {
  tenantId: string;
  apiKeyId: string;
}

/** Returns the owning tenant for a valid, non-revoked key, or null. Constant-time hash compare. */
export async function verifyApiKey(pool: Pool, plaintext: string, pepper: string): Promise<AuthenticatedTenant | null> {
  const parsed = parseApiKey(plaintext);
  if (!parsed) return null;
  const { rows } = await pool.query<{ id: string; tenant_id: string; key_hash: string }>(
    'SELECT id, tenant_id, key_hash FROM api_keys WHERE key_prefix = $1 AND revoked_at IS NULL',
    [parsed.prefix],
  );
  const row = rows[0];
  if (!row) return null;
  const expected = Buffer.from(row.key_hash, 'hex');
  const actual = Buffer.from(hashApiKey(plaintext, pepper), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return { tenantId: row.tenant_id, apiKeyId: row.id };
}
