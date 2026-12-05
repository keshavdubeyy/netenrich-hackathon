// Processing worker: turns pending jobs into incidents.
//
// Each job goes through two short transactions:
//   1. claim:    pick a tenant fairly, lease its most urgent pending job, in_flight += 1
//   2. complete: group the alert into an incident, mark the job completed, in_flight -= 1
//      (or, on error, schedule a retry / mark dead, in_flight -= 1)
// Invariant: tenant_scheduling_state.in_flight = number of that tenant's jobs in 'processing'.
// Every transition out of 'processing' (complete, fail, lease recovery) decrements it in the
// same transaction, and every write checks that this worker still holds the lease.
//
// Fairness: the next tenant is the one with the most urgent pending job (critical first),
// ties broken by who has waited longest (last_served_at), and only tenants below their
// max_in_flight cap are eligible. One tenant's backlog therefore holds at most max_in_flight
// workers while the remaining tenants keep being served.
//
// Lanes: 'critical' workers only claim priority-0 jobs, so critical alerts always have reserved
// capacity even when every general worker is busy with a warning/info backlog. 'all' workers take
// any job, critical first. Both lanes round-robin across tenants via last_served_at.
//
// Notifications: a notification_outbox row is written in the same transaction when an actionable
// (critical or warning) incident is opened or its severity escalates. dedupe_key
// incident:<id>:<severity> makes repeats impossible: further alerts on the same incident never notify.
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';

export interface WorkerOptions {
  workerId: string;
  /** 'critical' = reserved lane, priority-0 jobs only. Default 'all'. */
  lane?: 'critical' | 'all';
  leaseSeconds?: number;
  /** Retry delay = min(maxBackoffSeconds, 2^attempts) seconds. */
  maxBackoffSeconds?: number;
}

export interface ClaimedJob {
  jobId: string;
  tenantId: string;
  alertId: string;
  priority: number;
  attempts: number;
  maxAttempts: number;
}

export type ProcessOutcome =
  | { kind: 'idle' }
  | { kind: 'completed'; job: ClaimedJob; incidentId: string; createdIncident: boolean }
  | { kind: 'retry' | 'dead'; job: ClaimedJob; error: string }
  | { kind: 'lost_lease'; job: ClaimedJob };

/** Leases the next job, or returns null when no eligible tenant has runnable work. */
export async function claimJob(pool: Pool, opts: WorkerOptions): Promise<ClaimedJob | null> {
  // Short lease: a crashed worker strands a job for at most leaseSeconds + the recovery interval.
  const leaseSeconds = opts.leaseSeconds ?? 10;
  const criticalOnly = opts.lane === 'critical';
  return withTransaction(pool, async (client) => {
    // Lock one eligible tenant row; concurrent workers skip it and take the next tenant.
    const t = await client.query<{ tenant_id: string }>(
      `SELECT s.tenant_id
       FROM tenant_scheduling_state s
       CROSS JOIN LATERAL (
         SELECT j.priority FROM processing_jobs j
         WHERE j.tenant_id = s.tenant_id AND j.state = 'pending' AND j.run_after <= now()
           AND (NOT $1 OR j.priority = 0)
         ORDER BY j.priority, j.run_after
         LIMIT 1
       ) best
       WHERE s.in_flight < s.max_in_flight
       ORDER BY best.priority, s.last_served_at
       LIMIT 1
       FOR UPDATE OF s SKIP LOCKED`,
      [criticalOnly],
    );
    const tenantId = t.rows[0]?.tenant_id;
    if (!tenantId) return null;

    const j = await client.query<{
      id: string; alert_id: string; priority: number; attempts: number; max_attempts: number;
    }>(
      `UPDATE processing_jobs
       SET state = 'processing', locked_by = $2, locked_until = now() + make_interval(secs => $3),
           attempts = attempts + 1, updated_at = now()
       WHERE id = (
         SELECT id FROM processing_jobs
         WHERE tenant_id = $1 AND state = 'pending' AND run_after <= now()
           AND (NOT $4 OR priority = 0)
         ORDER BY priority, run_after
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, alert_id, priority, attempts, max_attempts`,
      [tenantId, opts.workerId, leaseSeconds, criticalOnly],
    );
    const job = j.rows[0];
    if (!job) return null; // its only runnable job was taken by another worker meanwhile

    await client.query(
      `UPDATE tenant_scheduling_state
       SET in_flight = in_flight + 1, last_served_at = now(), updated_at = now()
       WHERE tenant_id = $1`,
      [tenantId],
    );
    return {
      jobId: job.id, tenantId, alertId: job.alert_id, priority: job.priority,
      attempts: job.attempts, maxAttempts: job.max_attempts,
    };
  });
}

class LostLease extends Error {}

/** Locks the job row and confirms this worker still owns it (lease not expired and reassigned). */
async function lockOwnedJob(client: PoolClient, job: ClaimedJob, workerId: string) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM processing_jobs WHERE id = $1 AND state = 'processing' AND locked_by = $2 FOR UPDATE`,
    [job.jobId, workerId],
  );
  if (rowCount !== 1) throw new LostLease();
}

async function releaseSlot(client: PoolClient, tenantId: string) {
  await client.query(
    `UPDATE tenant_scheduling_state SET in_flight = in_flight - 1, updated_at = now() WHERE tenant_id = $1`,
    [tenantId],
  );
}

const ACTIONABLE = new Set(['critical', 'warning']);
const PRIORITY: Record<string, number> = { critical: 0, warning: 1, info: 2 };

/** Queues one notification per (incident, severity); returns false if it was already queued. */
async function queueNotification(
  client: PoolClient, job: ClaimedJob, incident: { id: string; severity: string; title: string; fingerprint: string },
  trigger: 'incident_opened' | 'severity_escalated',
) {
  if (!ACTIONABLE.has(incident.severity)) return false;
  const r = await client.query(
    `INSERT INTO notification_outbox (tenant_id, incident_id, alert_id, channel, priority, dedupe_key, payload)
     VALUES ($1, $2, $3, 'webhook', $4, $5, $6)
     ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
    [job.tenantId, incident.id, job.alertId, PRIORITY[incident.severity], `incident:${incident.id}:${incident.severity}`,
      JSON.stringify({ trigger, incident_id: incident.id, severity: incident.severity, title: incident.title,
        fingerprint: incident.fingerprint, alert_id: job.alertId })],
  );
  if (r.rowCount === 1) {
    await client.query(
      `INSERT INTO incident_events (tenant_id, incident_id, alert_id, event_type, details)
       VALUES ($1, $2, $3, 'notification_queued', $4)`,
      [job.tenantId, incident.id, job.alertId, JSON.stringify({ trigger, severity: incident.severity })]);
  }
  return r.rowCount === 1;
}

const SEVERITY_RANK_SQL = `CASE %s WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END`;
const rank = (expr: string) => SEVERITY_RANK_SQL.replace('%s', expr);

/**
 * Attaches the alert to the tenant's active incident for its fingerprint, creating one if needed.
 * Safe under concurrency: the partial unique index allows only one active incident per
 * (tenant, fingerprint); a worker that loses the race to create it attaches to the winner.
 */
async function groupIntoIncident(client: PoolClient, job: ClaimedJob) {
  const { rows } = await client.query<{
    fingerprint: string; severity: string; title: string; occurred_at: Date;
  }>(`SELECT fingerprint, severity, title, occurred_at FROM alerts WHERE id = $1 AND tenant_id = $2`,
    [job.alertId, job.tenantId]);
  const alert = rows[0];
  if (!alert) throw new Error(`alert ${job.alertId} not found`);

  for (let attempt = 0; attempt < 3; attempt++) {
    const created = await client.query<{ id: string }>(
      `INSERT INTO incidents (tenant_id, fingerprint, severity, title, alert_count, first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, $4, 1, $5, $5)
       ON CONFLICT (tenant_id, fingerprint) WHERE status IN ('open', 'acknowledged') DO NOTHING
       RETURNING id`,
      [job.tenantId, alert.fingerprint, alert.severity, alert.title, alert.occurred_at],
    );
    const newId = created.rows[0]?.id;
    if (newId) {
      await client.query(
        `INSERT INTO incident_events (tenant_id, incident_id, alert_id, event_type, details)
         VALUES ($1, $2, $3, 'created', $4), ($1, $2, $3, 'alert_attached', '{}')`,
        [job.tenantId, newId, job.alertId, JSON.stringify({ severity: alert.severity })],
      );
      await queueNotification(client, job,
        { id: newId, severity: alert.severity, title: alert.title, fingerprint: alert.fingerprint }, 'incident_opened');
      return { incidentId: newId, createdIncident: true };
    }

    const existing = await client.query<{ id: string; severity: string }>(
      `SELECT id, severity FROM incidents
       WHERE tenant_id = $1 AND fingerprint = $2 AND status IN ('open', 'acknowledged')
       FOR UPDATE`,
      [job.tenantId, alert.fingerprint],
    );
    const incident = existing.rows[0];
    if (!incident) continue; // resolved between our insert and select: try to create again

    const attached = await client.query(
      `INSERT INTO incident_events (tenant_id, incident_id, alert_id, event_type)
       VALUES ($1, $2, $3, 'alert_attached')
       ON CONFLICT (incident_id, alert_id) WHERE event_type = 'alert_attached' DO NOTHING`,
      [job.tenantId, incident.id, job.alertId],
    );
    if (attached.rowCount === 1) {
      const escalated = await client.query<{ severity: string; title: string }>(
        `UPDATE incidents
         SET alert_count = alert_count + 1,
             first_seen_at = LEAST(first_seen_at, $2),
             last_seen_at = GREATEST(last_seen_at, $2),
             severity = CASE WHEN ${rank('$3::text')} < ${rank('severity')} THEN $3 ELSE severity END,
             updated_at = now()
         WHERE id = $1
         RETURNING severity, title`,
        [incident.id, alert.occurred_at, alert.severity],
      );
      if (escalated.rows[0]!.severity !== incident.severity) {
        await client.query(
          `INSERT INTO incident_events (tenant_id, incident_id, alert_id, event_type, details)
           VALUES ($1, $2, $3, 'severity_changed', $4)`,
          [job.tenantId, incident.id, job.alertId,
            JSON.stringify({ from: incident.severity, to: escalated.rows[0]!.severity })],
        );
        await queueNotification(client, job, { id: incident.id, severity: escalated.rows[0]!.severity,
          title: escalated.rows[0]!.title, fingerprint: alert.fingerprint }, 'severity_escalated');
      }
    }
    return { incidentId: incident.id, createdIncident: false };
  }
  throw new Error(`could not attach alert ${job.alertId} to an incident`);
}

/** Groups the claimed job's alert and completes the job; on error schedules a retry or marks it dead. */
export async function processJob(pool: Pool, job: ClaimedJob, opts: WorkerOptions): Promise<ProcessOutcome> {
  try {
    return await withTransaction(pool, async (client) => {
      await lockOwnedJob(client, job, opts.workerId);
      const { incidentId, createdIncident } = await groupIntoIncident(client, job);
      await client.query(
        `UPDATE processing_jobs
         SET state = 'completed', completed_at = now(), locked_by = NULL, locked_until = NULL,
             updated_at = now()   -- last_error is kept as history (e.g. 'lease expired' = recovered)
         WHERE id = $1`,
        [job.jobId],
      );
      await releaseSlot(client, job.tenantId);
      return { kind: 'completed' as const, job, incidentId, createdIncident };
    });
  } catch (err) {
    if (err instanceof LostLease) return { kind: 'lost_lease', job };
    return failJob(pool, job, opts, (err as Error).message);
  }
}

async function failJob(pool: Pool, job: ClaimedJob, opts: WorkerOptions, error: string): Promise<ProcessOutcome> {
  const maxBackoff = opts.maxBackoffSeconds ?? 60;
  const dead = job.attempts >= job.maxAttempts;
  try {
    return await withTransaction(pool, async (client) => {
      await lockOwnedJob(client, job, opts.workerId);
      await client.query(
        `UPDATE processing_jobs
         SET state = $2, locked_by = NULL, locked_until = NULL, last_error = left($3, 2000),
             run_after = now() + make_interval(secs => least($4::float8, power(2, attempts))),
             updated_at = now()
         WHERE id = $1`,
        [job.jobId, dead ? 'dead' : 'pending', error, maxBackoff],
      );
      await releaseSlot(client, job.tenantId);
      return { kind: dead ? ('dead' as const) : ('retry' as const), job, error };
    });
  } catch (err) {
    if (err instanceof LostLease) return { kind: 'lost_lease', job };
    throw err;
  }
}

/** Claims and processes one job. */
export async function processNext(pool: Pool, opts: WorkerOptions): Promise<ProcessOutcome> {
  const job = await claimJob(pool, opts);
  if (!job) return { kind: 'idle' };
  return processJob(pool, job, opts);
}

/**
 * Returns jobs whose worker died (lease expired) to the queue, or marks them dead when out of
 * attempts, and gives the tenant its slots back, all in one statement.
 */
export async function recoverExpiredLeases(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ recovered: number }>(
    `WITH expired AS (
       UPDATE processing_jobs
       SET state = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
           locked_by = NULL, locked_until = NULL, last_error = 'lease expired', updated_at = now()
       WHERE state = 'processing' AND locked_until < now()
       RETURNING tenant_id
     ), per_tenant AS (
       SELECT tenant_id, count(*)::int AS n FROM expired GROUP BY tenant_id
     ), released AS (
       UPDATE tenant_scheduling_state s
       SET in_flight = s.in_flight - p.n, updated_at = now()
       FROM per_tenant p WHERE s.tenant_id = p.tenant_id
       RETURNING p.n
     )
     SELECT coalesce(sum(n), 0)::int AS recovered FROM released`,
  );
  return rows[0]!.recovered;
}

/**
 * Puts dead jobs back in the queue for another round of attempts. Dead jobs are kept (never
 * deleted) precisely so they can be inspected and retried. Returns the number requeued.
 */
export async function retryDeadJobs(pool: Pool, filter: { tenantId?: string; jobIds?: string[] } = {}): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE processing_jobs
     SET state = 'pending', attempts = 0, run_after = now(), updated_at = now()
     WHERE state = 'dead'
       AND ($1::uuid IS NULL OR tenant_id = $1)
       AND ($2::uuid[] IS NULL OR id = ANY($2))`,
    [filter.tenantId ?? null, filter.jobIds ?? null],
  );
  return rowCount ?? 0;
}
