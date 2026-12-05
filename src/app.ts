import path from 'node:path';
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import { errorHandler, notFound } from './middleware/errors';
import { adminRouter } from './routes/admin';
import { alertsRouter } from './routes/alerts';
import { healthRouter } from './routes/health';
import type { Simulator } from './sim/live';

// public/ sits at the project root: ../public from src/, ../../public from dist/src/.
const PUBLIC_DIR = path.resolve(__dirname, __dirname.includes(`${path.sep}dist${path.sep}`) ? '../../public' : '../public');

/** Builds the Express app with injected dependencies so tests can supply their own pool. */
export function createApp(deps: { pool: Pool; apiKeyPepper: string; adminToken?: string; simulator?: Simulator }): Express {
  const app = express();
  app.disable('x-powered-by');
  // Alert payloads are a few KB; 1 MB fits a 500-alert batch with headroom.
  app.use(express.json({ limit: '1mb' }));

  // Live dashboard (static page; its data comes from the token-protected /v1/admin/* APIs).
  app.use(express.static(PUBLIC_DIR, {
    index: 'index.html',
    setHeaders: (res) => {
      res.setHeader('Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
    },
  }));
  app.use(healthRouter(deps.pool));
  app.use(alertsRouter(deps.pool, deps.apiKeyPepper));
  app.use(adminRouter(deps.pool, deps.adminToken, deps.simulator));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
