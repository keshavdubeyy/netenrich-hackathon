// Local notification receiver: stands in for a pager/webhook endpoint and records when each
// notification actually arrived (database clock, same clock as alerts.received_at).
//   npm run receiver     (listens on 127.0.0.1:RECEIVER_PORT, default 4100)
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import { loadConfig } from '../config';
import { createPool } from '../db/pool';

export function createReceiverApp(pool: Pool): Express {
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.post('/notify', async (req, res) => {
    const outboxId = Number(req.body?.outbox_id);
    const tenantId = req.body?.tenant_id;
    if (!Number.isSafeInteger(outboxId) || typeof tenantId !== 'string') {
      res.status(400).json({ error: 'bad_request' });
      return;
    }
    try {
      // First delivery wins received_at; redeliveries are counted, not re-recorded.
      await pool.query(
        `INSERT INTO notification_receipts (outbox_id, tenant_id, payload) VALUES ($1, $2, $3)
         ON CONFLICT (outbox_id) DO UPDATE SET delivery_count = notification_receipts.delivery_count + 1`,
        [outboxId, tenantId, JSON.stringify(req.body)]);
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'internal_error' });
    }
  });
  return app;
}

if (require.main === module) {
  void (async () => {
    const config = loadConfig();
    const pool = createPool(config.databaseUrl, 4);
    const port = Number(process.env.RECEIVER_PORT ?? 4100);
    const server = createReceiverApp(pool).listen(port, '127.0.0.1', () =>
      console.log(JSON.stringify({ level: 'info', msg: 'notification receiver listening', port })));
    const stop = () => server.close(() => void pool.end().finally(() => process.exit(0)));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  })();
}
