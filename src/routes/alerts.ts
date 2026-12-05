import { Router } from 'express';
import type { Pool } from 'pg';
import { requireApiKey } from '../middleware/auth';
import { ingestAlert, ingestBatch, MAX_BATCH, validateAlert, type ValidAlert } from '../services/ingest';

// PostgreSQL cannot store some JSON strings in jsonb (e.g. "\u0000"): a client error, not a 500.
const UNSTORABLE_JSON = new Set(['22P05', '22021']);

export function alertsRouter(pool: Pool, apiKeyPepper: string): Router {
  const router = Router();

  // 202: stored and queued (committed). 200: duplicate of an alert already stored.
  router.post('/v1/alerts', requireApiKey(pool, apiKeyPepper), async (req, res, next) => {
    const result = validateAlert(req.body);
    if (!result.ok) {
      res.status(422).json({ error: 'validation_failed', details: result.errors });
      return;
    }
    try {
      // Tenant always comes from the API key; any tenant field in the body is just payload.
      const { status, alertId } = await ingestAlert(pool, req.tenant!.tenantId, result.alert);
      res.status(status === 'accepted' ? 202 : 200).json({ status, alert_id: alertId });
    } catch (err) {
      if (UNSTORABLE_JSON.has((err as { code?: string }).code ?? '')) {
        res.status(422).json({ error: 'validation_failed', details: ['payload contains characters that cannot be stored'] });
        return;
      }
      next(err);
    }
  });

  // Batch: up to MAX_BATCH alerts, all-or-nothing. Any invalid item rejects the whole batch (422,
  // with per-index errors) so the sender can fix and resend it; retries are safe (duplicates).
  router.post('/v1/alerts/batch', requireApiKey(pool, apiKeyPepper), async (req, res, next) => {
    const items: unknown = req.body?.alerts;
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH) {
      res.status(422).json({ error: 'validation_failed', details: [`alerts must be an array of 1-${MAX_BATCH} alerts`] });
      return;
    }
    const valid: ValidAlert[] = [];
    const errors: Array<{ index: number; details: string[] }> = [];
    items.forEach((item, index) => {
      const r = validateAlert(item);
      if (r.ok) valid.push(r.alert);
      else errors.push({ index, details: r.errors });
    });
    if (errors.length > 0) {
      res.status(422).json({ error: 'validation_failed', items: errors });
      return;
    }
    try {
      const results = await ingestBatch(pool, req.tenant!.tenantId, valid);
      const accepted = results.filter((r) => r.status === 'accepted').length;
      res.status(accepted > 0 ? 202 : 200).json({
        accepted, duplicates: results.length - accepted,
        results: results.map((r) => ({ index: r.index, status: r.status, alert_id: r.alertId })),
      });
    } catch (err) {
      if (UNSTORABLE_JSON.has((err as { code?: string }).code ?? '')) {
        res.status(422).json({ error: 'validation_failed', details: ['payload contains characters that cannot be stored'] });
        return;
      }
      next(err);
    }
  });

  return router;
}
