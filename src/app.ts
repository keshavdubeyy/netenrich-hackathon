import express, { type Express } from 'express';
import type { Pool } from 'pg';
import { errorHandler, notFound } from './middleware/errors';
import { healthRouter } from './routes/health';

/** Builds the Express app with injected dependencies so tests can supply their own pool. */
export function createApp(deps: { pool: Pool }): Express {
  const app = express();
  app.disable('x-powered-by');
  // Small body limit: alert payloads are expected to be a few KB.
  app.use(express.json({ limit: '256kb' }));

  app.use(healthRouter(deps.pool));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
