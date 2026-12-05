import type { Pool } from 'pg';

export interface DbCheck {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

/** Round-trips a trivial query with a hard timeout so /ready never hangs. */
export async function checkDatabase(pool: Pool, timeoutMs = 2_000): Promise<DbCheck> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    return { ok: false, latencyMs: Math.round(performance.now() - started), error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
