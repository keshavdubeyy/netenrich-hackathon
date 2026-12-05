import { Router } from 'express';
import type { Pool } from 'pg';
import { checkDatabase } from '../services/health';

export function healthRouter(pool: Pool): Router {
  const router = Router();

  // Liveness: the process is up and the event loop responds. No dependencies checked,
  // so a database outage does not cause an orchestrator to restart healthy processes.
  router.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
  });

  // Readiness: can this instance serve traffic right now? Requires the database.
  router.get('/ready', async (_req, res) => {
    const db = await checkDatabase(pool);
    // Do not leak driver error text to unauthenticated callers.
    res.status(db.ok ? 200 : 503).json({
      status: db.ok ? 'ready' : 'not_ready',
      checks: { database: { ok: db.ok, latencyMs: db.latencyMs } },
    });
    if (!db.ok) {
      console.error(JSON.stringify({ level: 'warn', msg: 'readiness check failed', error: db.error }));
    }
  });

  return router;
}
