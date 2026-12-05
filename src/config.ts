// Loads and validates environment configuration once, at startup.
// Fails fast with a clear message instead of failing later on first use.

try {
  // Node >= 21.7 built-in .env loader; existing process env vars take precedence.
  process.loadEnvFile();
} catch {
  // No .env file: rely on the real environment (e.g. containers, CI).
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.includes('CHANGE_ME')) {
    throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  }
  return value;
}

function intFrom(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

export interface Config {
  nodeEnv: string;
  port: number;
  databaseUrl: string;
  pgPoolMax: number;
  apiKeyPepper: string;
  /** Optional; the admin read API is disabled without it. */
  adminToken?: string;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const config: Config = {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    port: intFrom('PORT', 3000),
    databaseUrl: overrides.databaseUrl ?? required('DATABASE_URL'),
    pgPoolMax: intFrom('PG_POOL_MAX', 10),
    apiKeyPepper: overrides.apiKeyPepper ?? required('API_KEY_PEPPER'),
    adminToken: process.env.ADMIN_API_TOKEN || undefined,
    ...overrides,
  };
  if (config.adminToken !== undefined && (config.adminToken.length < 32 || config.adminToken.includes('CHANGE_ME'))) {
    throw new Error('ADMIN_API_TOKEN must be at least 32 characters (or unset to disable the admin API)');
  }
  if (config.apiKeyPepper.length < 32) {
    throw new Error('API_KEY_PEPPER must be at least 32 characters');
  }
  return config;
}
