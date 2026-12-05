// Operator read APIs for the dashboard (cross-tenant), plus requeueing dead jobs.
// Auth: `Authorization: Bearer <ADMIN_API_TOKEN>`. Disabled (503) when no token is configured.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import {
  getCustomers, getIncident, getLatency, getMetrics, getQueueDepth, getRequirements, getWorkerActivity,
  listIncidents, listNotifications, transitionIncident,
} from '../services/metrics';
import type { Simulator } from '../sim/live';
import { retryDeadJobs } from '../workers/processor';

const digest = (s: string) => createHash('sha256').update(s).digest();

function requireAdmin(token: string | undefined) {
  const expected = token ? digest(token) : null;
  return (req: Request, res: Response, next: NextFunction) => {
    if (!expected) {
      res.status(503).json({ error: 'admin_api_disabled' });
      return;
    }
    const [scheme, given] = (req.get('authorization') ?? '').split(' ');
    if (scheme !== 'Bearer' || !given || !timingSafeEqual(digest(given), expected)) {
      res.status(401).json({ error: 'invalid_admin_token' });
      return;
    }
    next();
  };
}

const str = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : undefined);
const limit = (v: unknown, max = 200) => Math.min(max, Math.max(1, Number.parseInt(String(v ?? '50'), 10) || 50));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BENCH_DIR = path.resolve(__dirname, __dirname.includes(`${path.sep}dist${path.sep}`) ? '../../../docs/benchmarks' : '../../docs/benchmarks');
const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString();
const sinceOf = (v: unknown) => {
  const s = str(v);
  return s && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : hourAgo();
};

export function adminRouter(pool: Pool, adminToken: string | undefined, simulator?: Simulator): Router {
  const router = Router();
  router.use('/v1/admin', requireAdmin(adminToken));
  const wrap = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(await fn(req));
    } catch (err) {
      next(err);
    }
  };

  router.get('/v1/admin/metrics', wrap(() => getMetrics(pool)));
  router.get('/v1/admin/queue', wrap((req) => getQueueDepth(pool, limit(req.query.limit))));
  router.get('/v1/admin/incidents', wrap((req) => listIncidents(pool, {
    tenant: str(req.query.tenant), status: str(req.query.status), severity: str(req.query.severity), limit: limit(req.query.limit),
  })));
  router.get('/v1/admin/notifications', wrap((req) => listNotifications(pool, {
    tenant: str(req.query.tenant), limit: limit(req.query.limit),
  })));
  router.get('/v1/admin/latency', async (req, res, next) => {
    // Default window: last hour. Seed alerts carry synthetic past received_at values, so an
    // all-time window (since=all) mixes them in with huge, meaningless latencies.
    const raw = str(req.query.since);
    if (raw && raw !== 'all' && !Number.isFinite(Date.parse(raw))) {
      res.status(422).json({ error: 'validation_failed', details: ['since must be an ISO 8601 timestamp or "all"'] });
      return;
    }
    const since = raw === 'all' ? undefined : raw ?? new Date(Date.now() - 3_600_000).toISOString();
    try {
      res.json({ since: since ?? null, ...(await getLatency(pool, { since, tenant: str(req.query.tenant) })) });
    } catch (err) {
      next(err);
    }
  });
  router.get('/v1/admin/incidents/:id', async (req, res, next) => {
    if (!UUID.test(req.params.id)) { res.status(404).json({ error: 'not_found' }); return; }
    try {
      const inc = await getIncident(pool, req.params.id);
      if (!inc) res.status(404).json({ error: 'not_found' }); else res.json(inc);
    } catch (err) { next(err); }
  });
  for (const action of ['acknowledge', 'resolve'] as const) {
    router.post(`/v1/admin/incidents/:id/${action}`, async (req, res, next) => {
      if (!UUID.test(String(req.params.id))) { res.status(404).json({ error: 'not_found' }); return; }
      try {
        const r = await transitionIncident(pool, String(req.params.id), action);
        if (!r) res.status(409).json({ error: 'invalid_state', detail: `incident is not ${action === 'acknowledge' ? 'open' : 'open or acknowledged'}` });
        else res.json(r);
      } catch (err) { next(err); }
    });
  }
  router.get('/v1/admin/customers', wrap((req) => getCustomers(pool, { since: sinceOf(req.query.since), limit: limit(req.query.limit) })));
  router.get('/v1/admin/requirements', wrap((req) => getRequirements(pool, sinceOf(req.query.since))));
  router.get('/v1/admin/workers', wrap(() => getWorkerActivity(pool)));
  // Latest recorded full-scale benchmark (written by npm run simulate:full).
  router.get('/v1/admin/benchmark', (_req, res) => {
    try {
      const files = readdirSync(BENCH_DIR).filter((f) => /^fullscale-[a-z0-9]+\.json$/.test(f)).sort();
      const latest = files.at(-1);
      if (!latest) { res.status(404).json({ error: 'no_benchmark' }); return; }
      res.json({ file: latest, ...JSON.parse(readFileSync(path.join(BENCH_DIR, latest), 'utf8')) });
    } catch {
      res.status(404).json({ error: 'no_benchmark' });
    }
  });

  // Simulator (only when the server was started with ENABLE_SIMULATOR=1).
  router.use('/v1/admin/sim', (_req, res, next) => {
    if (!simulator) { res.status(404).json({ error: 'simulator_disabled', detail: 'start the API with ENABLE_SIMULATOR=1' }); return; }
    next();
  });
  const slug = (v: unknown, d: string) => (typeof v === 'string' && /^[a-z0-9-]{2,63}$/.test(v) ? v : d);
  const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);
  router.get('/v1/admin/sim', (_req, res) => { res.json(simulator!.state); });
  router.post('/v1/admin/sim/normal', (req, res) => { simulator!.setNormal(Boolean(req.body?.on), num(req.body?.per_minute, 500)); res.json(simulator!.state); });
  router.post('/v1/admin/sim/storm', wrap(async (req) => {
    if (req.body?.stop) simulator!.stopStorm();
    else await simulator!.startStorm(slug(req.body?.customer, 'cloudgrid'), num(req.body?.alerts, 20_000), num(req.body?.per_second, 667));
    return simulator!.state;
  }));
  router.post('/v1/admin/sim/critical', wrap((req) => simulator!.critical(slug(req.body?.customer, 'novabank'))));
  router.post('/v1/admin/sim/duplicate', wrap((req) => simulator!.duplicate(slug(req.body?.customer, 'medicore'), Math.min(10, num(req.body?.times, 3)))));
  router.post('/v1/admin/sim/worker-failure', wrap((req) => simulator!.workerFailure(num(req.body?.jobs, 20))));
  router.post('/v1/admin/sim/stop', (_req, res) => { simulator!.stopAll(); res.json(simulator!.state); });

  // Dead jobs are retained for inspection; this puts them back in the queue.
  router.post('/v1/admin/jobs/retry-dead', async (req, res, next) => {
    const ids: unknown = req.body?.job_ids;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string' && UUID.test(i)))) {
      res.status(422).json({ error: 'validation_failed', details: ['job_ids must be an array of UUIDs'] });
      return;
    }
    try {
      res.json({ requeued: await retryDeadJobs(pool, { jobIds: ids as string[] | undefined }) });
    } catch (err) {
      next(err);
    }
  });
  return router;
}
