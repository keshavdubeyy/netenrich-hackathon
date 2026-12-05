// Read models for the dashboard. Every number is computed from database rows at request time.
import type { Pool } from 'pg';

const ms = (expr: string) => `round((extract(epoch FROM (${expr})) * 1000)::numeric, 1)::float8`;

/** Reconciliation + headline counts. */
export async function getMetrics(pool: Pool) {
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*) FROM alerts)::int AS alerts_total,
      (SELECT count(*) FROM tenants)::int AS tenants_total,
      (SELECT coalesce(json_object_agg(state, n), '{}') FROM
         (SELECT state, count(*)::int AS n FROM processing_jobs GROUP BY state) s) AS jobs_by_state,
      (SELECT count(*) FROM alerts a WHERE NOT EXISTS (SELECT 1 FROM processing_jobs j WHERE j.alert_id = a.id))::int
        AS alerts_without_job,
      (SELECT count(*) FROM processing_jobs j WHERE j.state = 'completed' AND NOT EXISTS (
         SELECT 1 FROM incident_events e WHERE e.alert_id = j.alert_id AND e.event_type = 'alert_attached'))::int
        AS completed_without_incident,
      (SELECT coalesce(json_object_agg(status, n), '{}') FROM
         (SELECT status, count(*)::int AS n FROM incidents GROUP BY status) s) AS incidents_by_status,
      (SELECT coalesce(json_object_agg(severity, n), '{}') FROM
         (SELECT severity, count(*)::int AS n FROM incidents WHERE status <> 'resolved' GROUP BY severity) s)
        AS active_incidents_by_severity,
      (SELECT coalesce(json_object_agg(state, n), '{}') FROM
         (SELECT state, count(*)::int AS n FROM notification_outbox GROUP BY state) s) AS notifications_by_state,
      (SELECT count(*) FROM notification_receipts)::int AS notifications_received,
      (SELECT coalesce(sum(delivery_count - 1), 0) FROM notification_receipts)::int AS notification_redeliveries,
      now() AS as_of`);
  const r = rows[0];
  const jobs = r.jobs_by_state as Record<string, number>;
  const jobsTotal = Object.values(jobs).reduce((a, b) => a + b, 0);
  return {
    ...r,
    reconciliation: {
      alerts: r.alerts_total,
      jobs: jobsTotal,
      completed: jobs.completed ?? 0,
      pending: jobs.pending ?? 0,
      processing: jobs.processing ?? 0,
      dead: jobs.dead ?? 0,
      alerts_without_job: r.alerts_without_job,
      completed_without_incident: r.completed_without_incident,
      balanced: r.alerts_without_job === 0 && jobsTotal === r.alerts_total && r.completed_without_incident === 0,
    },
  };
}

/** Per-tenant backlog, busiest first. */
export async function getQueueDepth(pool: Pool, limit = 50) {
  const { rows } = await pool.query(`
    SELECT t.slug, t.name, s.in_flight, s.max_in_flight, s.last_served_at,
           count(*) FILTER (WHERE j.state = 'pending' AND j.priority = 0)::int AS pending_critical,
           count(*) FILTER (WHERE j.state = 'pending' AND j.priority = 1)::int AS pending_warning,
           count(*) FILTER (WHERE j.state = 'pending' AND j.priority = 2)::int AS pending_info,
           count(*) FILTER (WHERE j.state = 'processing')::int AS processing,
           count(*) FILTER (WHERE j.state = 'dead')::int AS dead,
           ${ms(`now() - min(j.created_at) FILTER (WHERE j.state = 'pending')`)} AS oldest_pending_ms
    FROM processing_jobs j
    JOIN tenants t ON t.id = j.tenant_id
    JOIN tenant_scheduling_state s ON s.tenant_id = j.tenant_id
    WHERE j.state <> 'completed'
    GROUP BY t.id, s.tenant_id
    ORDER BY count(*) FILTER (WHERE j.state = 'pending') DESC, t.slug
    LIMIT $1`, [limit]);
  return rows;
}

export async function listIncidents(pool: Pool, f: { tenant?: string; status?: string; severity?: string; limit: number }) {
  const { rows } = await pool.query(`
    SELECT i.id, t.slug AS tenant, i.status, i.severity, i.title, i.fingerprint, i.alert_count,
           i.first_seen_at, i.last_seen_at, i.created_at,
           (SELECT count(*) FROM notification_outbox o WHERE o.incident_id = i.id)::int AS notifications
    FROM incidents i JOIN tenants t ON t.id = i.tenant_id
    WHERE ($1::text IS NULL OR t.slug = $1)
      AND ($2::text IS NULL OR i.status = $2)
      AND ($3::text IS NULL OR i.severity = $3)
    ORDER BY i.last_seen_at DESC
    LIMIT $4`, [f.tenant ?? null, f.status ?? null, f.severity ?? null, f.limit]);
  return rows;
}

export async function listNotifications(pool: Pool, f: { tenant?: string; limit: number }) {
  const { rows } = await pool.query(`
    SELECT o.id, t.slug AS tenant, o.incident_id, o.channel, o.payload->>'trigger' AS trigger,
           o.payload->>'severity' AS severity, o.state, o.attempts, o.last_error,
           a.received_at AS alert_received_at, o.created_at AS queued_at, o.sent_at,
           r.received_at AS delivered_at, r.delivery_count,
           ${ms('r.received_at - a.received_at')} AS ingest_to_delivery_ms
    FROM notification_outbox o
    JOIN tenants t ON t.id = o.tenant_id
    LEFT JOIN alerts a ON a.id = o.alert_id
    LEFT JOIN notification_receipts r ON r.outbox_id = o.id
    WHERE ($1::text IS NULL OR t.slug = $1)
    ORDER BY o.id DESC
    LIMIT $2`, [f.tenant ?? null, f.limit]);
  return rows;
}

/**
 * Measured latencies from stored timestamps:
 *  processing: alerts.received_at (ingest commit) -> processing_jobs.completed_at
 *  notification: alerts.received_at of the triggering alert -> notification_receipts.received_at
 */
export async function getLatency(pool: Pool, f: { since?: string; tenant?: string }) {
  const pct = (expr: string) => `
      count(*)::int AS n,
      ${ms(`percentile_cont(0.5) WITHIN GROUP (ORDER BY ${expr})`)} AS p50_ms,
      ${ms(`percentile_cont(0.95) WITHIN GROUP (ORDER BY ${expr})`)} AS p95_ms,
      ${ms(`percentile_cont(0.99) WITHIN GROUP (ORDER BY ${expr})`)} AS p99_ms,
      ${ms(`max(${expr})`)} AS max_ms`;
  const params = [f.since ?? null, f.tenant ?? null];
  const processing = await pool.query(`
    SELECT a.severity, ${pct('j.completed_at - a.received_at')}
    FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id JOIN tenants t ON t.id = a.tenant_id
    WHERE j.state = 'completed' AND ($1::timestamptz IS NULL OR a.received_at >= $1)
      AND ($2::text IS NULL OR t.slug = $2)
    GROUP BY a.severity ORDER BY min(j.priority)`, params);
  const notification = await pool.query(`
    SELECT o.payload->>'severity' AS severity, ${pct('r.received_at - a.received_at')}
    FROM notification_receipts r
    JOIN notification_outbox o ON o.id = r.outbox_id
    JOIN alerts a ON a.id = o.alert_id JOIN tenants t ON t.id = a.tenant_id
    WHERE ($1::timestamptz IS NULL OR a.received_at >= $1) AND ($2::text IS NULL OR t.slug = $2)
    GROUP BY 1 ORDER BY min(o.priority)`, params);
  return { processing: processing.rows, notification: notification.rows };
}

export async function getIncident(pool: Pool, id: string) {
  const { rows } = await pool.query(`
    SELECT i.*, t.slug AS tenant, t.name AS tenant_name FROM incidents i JOIN tenants t ON t.id = i.tenant_id WHERE i.id = $1`, [id]);
  if (!rows[0]) return null;
  const [alerts, events, notifications] = await Promise.all([
    pool.query(`
      SELECT a.id, a.event_id, a.severity, a.title, a.service, a.environment, a.region, a.occurred_at, a.received_at
      FROM incident_events e JOIN alerts a ON a.id = e.alert_id
      WHERE e.incident_id = $1 AND e.event_type = 'alert_attached'
      ORDER BY a.received_at DESC LIMIT 50`, [id]),
    pool.query(`SELECT event_type, alert_id, details, created_at FROM incident_events
                WHERE incident_id = $1 AND event_type <> 'alert_attached' ORDER BY id`, [id]),
    pool.query(`
      SELECT o.id, o.payload->>'trigger' AS trigger, o.payload->>'severity' AS severity, o.state, o.sent_at,
             r.received_at AS delivered_at, ${ms('r.received_at - a.received_at')} AS ingest_to_delivery_ms
      FROM notification_outbox o LEFT JOIN notification_receipts r ON r.outbox_id = o.id LEFT JOIN alerts a ON a.id = o.alert_id
      WHERE o.incident_id = $1 ORDER BY o.id`, [id]),
  ]);
  return { ...rows[0], alerts: alerts.rows, timeline: events.rows, notifications: notifications.rows };
}

/** Acknowledge or resolve. Returns the updated incident, or null if not found / not in a valid state. */
export async function transitionIncident(pool: Pool, id: string, action: 'acknowledge' | 'resolve') {
  const sql = action === 'acknowledge'
    ? `UPDATE incidents SET status = 'acknowledged', acknowledged_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'open' RETURNING id, tenant_id, status`
    : `UPDATE incidents SET status = 'resolved', resolved_at = now(), updated_at = now()
       WHERE id = $1 AND status IN ('open', 'acknowledged') RETURNING id, tenant_id, status`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(sql, [id]);
    if (rows[0]) {
      await client.query(`INSERT INTO incident_events (tenant_id, incident_id, event_type) VALUES ($1, $2, $3)`,
        [rows[0].tenant_id, id, action === 'acknowledge' ? 'acknowledged' : 'resolved']);
    }
    await client.query('COMMIT');
    return rows[0] ?? null;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Per-customer volume, backlog and latency in a window. */
export async function getCustomers(pool: Pool, f: { since: string; limit: number }) {
  const { rows } = await pool.query(`
    WITH w AS (
      SELECT a.tenant_id, a.severity, a.received_at, j.state, j.completed_at
      FROM alerts a JOIN processing_jobs j ON j.alert_id = a.id WHERE a.received_at >= $1
    )
    SELECT t.slug, t.name, t.plan, count(*)::int AS alerts,
           count(*) FILTER (WHERE w.severity = 'critical')::int AS critical,
           count(*) FILTER (WHERE w.state = 'pending')::int AS pending,
           count(*) FILTER (WHERE w.state = 'dead')::int AS dead,
           ${ms(`percentile_cont(0.5) WITHIN GROUP (ORDER BY w.completed_at - w.received_at)`)} AS p50_processing_ms,
           ${ms(`percentile_cont(0.95) WITHIN GROUP (ORDER BY w.completed_at - w.received_at)`)} AS p95_processing_ms,
           ${ms(`max(w.completed_at - w.received_at) FILTER (WHERE w.severity = 'critical')`)} AS max_critical_processing_ms
    FROM w JOIN tenants t ON t.id = w.tenant_id
    GROUP BY t.id ORDER BY count(*) DESC LIMIT $2`, [f.since, f.limit]);
  return rows;
}

/**
 * The four problem-statement requirements, evaluated from database rows in a window.
 *  R1 no alert lost:   every accepted alert has a job, and every completed job's alert is in an incident.
 *  R2 not flooded:     no incident was notified twice at the same severity (at most one page per
 *                      incident per severity level), reported with the alert-to-page ratio.
 *  R3 critical <= 30s: every critical alert is covered by a delivered critical page for its incident within
 *                      30 s of its ingestion (0 s if that incident was already paged at critical before the
 *                      alert arrived), and no critical alert has been waiting unpaged for more than 30 s.
 *  R4 burst isolation: critical alerts of customers other than the one with the largest backlog in the
 *                      window are covered within 30 s.
 */
export async function getRequirements(pool: Pool, since: string) {
  const { rows } = await pool.query(`
    WITH crit AS (
      SELECT a.id, a.tenant_id, a.received_at, e.incident_id
      FROM alerts a LEFT JOIN incident_events e ON e.alert_id = a.id AND e.event_type = 'alert_attached'
      WHERE a.severity = 'critical' AND a.received_at >= $1
    ), page AS (
      SELECT o.incident_id, min(r.received_at) AS delivered_at
      FROM notification_outbox o JOIN notification_receipts r ON r.outbox_id = o.id
      WHERE o.payload->>'severity' = 'critical' GROUP BY 1
    ), cov AS (
      SELECT c.tenant_id, c.received_at,
             CASE WHEN p.delivered_at IS NULL THEN NULL
                  ELSE greatest(0, extract(epoch FROM p.delivered_at - c.received_at) * 1000) END AS ms
      FROM crit c LEFT JOIN page p ON p.incident_id = c.incident_id
    ), burst AS (
      SELECT j.tenant_id FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id
      WHERE a.received_at >= $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1
    )
    SELECT
      (SELECT count(*) FROM alerts WHERE received_at >= $1)::int AS alerts,
      (SELECT count(*) FROM alerts a WHERE a.received_at >= $1 AND NOT EXISTS (SELECT 1 FROM processing_jobs j WHERE j.alert_id = a.id))::int AS without_job,
      (SELECT count(*) FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id WHERE a.received_at >= $1 AND j.state = 'completed'
         AND NOT EXISTS (SELECT 1 FROM incident_events e WHERE e.alert_id = j.alert_id AND e.event_type = 'alert_attached'))::int AS completed_without_incident,
      (SELECT count(*) FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id WHERE a.received_at >= $1 AND j.state = 'dead')::int AS dead,
      (SELECT count(*) FROM notification_outbox WHERE created_at >= $1)::int AS notifications,
      (SELECT count(*) FROM (SELECT 1 FROM notification_outbox WHERE created_at >= $1 GROUP BY incident_id, payload->>'severity' HAVING count(*) > 1) d)::int AS repeated_pages,
      (SELECT count(*) FROM cov)::int AS critical_alerts,
      (SELECT count(*) FROM cov WHERE ms > 30000)::int AS critical_over_30s,
      (SELECT count(*) FROM cov WHERE ms IS NULL AND received_at < now() - interval '30 seconds')::int AS critical_unpaged_over_30s,
      (SELECT count(*) FROM cov WHERE ms IS NULL)::int AS critical_not_yet_paged,
      (SELECT round(max(ms))::int FROM cov) AS critical_max_ms,
      (SELECT round((percentile_cont(0.95) WITHIN GROUP (ORDER BY ms))::numeric)::int FROM cov) AS critical_p95_ms,
      (SELECT slug FROM tenants WHERE id = (SELECT tenant_id FROM burst)) AS busiest_customer,
      (SELECT count(*) FROM cov WHERE tenant_id IS DISTINCT FROM (SELECT tenant_id FROM burst))::int AS others_critical_alerts,
      (SELECT count(*) FROM cov WHERE tenant_id IS DISTINCT FROM (SELECT tenant_id FROM burst)
         AND (ms > 30000 OR (ms IS NULL AND received_at < now() - interval '30 seconds')))::int AS others_critical_late,
      (SELECT round(max(ms))::int FROM cov WHERE tenant_id IS DISTINCT FROM (SELECT tenant_id FROM burst)) AS others_critical_max_ms`, [since]);
  const r = rows[0];
  return {
    since,
    raw: r,
    requirements: [
      { id: 'R1', name: 'No alert is lost', pass: r.without_job === 0 && r.completed_without_incident === 0,
        evidence: `${r.alerts} accepted; ${r.without_job} without a job; ${r.completed_without_incident} processed but not in an incident; ${r.dead} failed jobs retained for retry` },
      { id: 'R2', name: 'Engineers are not flooded', pass: r.repeated_pages === 0,
        evidence: `${r.notifications} notifications for ${r.alerts} alerts; ${r.repeated_pages} incidents paged twice at the same severity` },
      { id: 'R3', name: 'Critical alerts reach engineers within 30 s', pass: r.critical_over_30s === 0 && r.critical_unpaged_over_30s === 0,
        evidence: `${r.critical_alerts} critical alerts; p95 ${r.critical_p95_ms ?? '-'} ms, max ${r.critical_max_ms ?? '-'} ms; ${r.critical_over_30s} over 30 s; ${r.critical_unpaged_over_30s} unpaged > 30 s; ${r.critical_not_yet_paged} awaiting page` },
      { id: 'R4', name: "One customer's burst does not slow others", pass: r.others_critical_late === 0,
        evidence: `busiest: ${r.busiest_customer ?? '-'}; other customers: ${r.others_critical_alerts} critical alerts, max ${r.others_critical_max_ms ?? '-'} ms, ${r.others_critical_late} later than 30 s` },
    ],
  };
}

/** Is any worker alive? Derived from job activity, since workers do not register themselves. */
export async function getWorkerActivity(pool: Pool) {
  const { rows } = await pool.query(`
    SELECT (SELECT count(*) FROM processing_jobs WHERE completed_at > now() - interval '10 seconds')::int AS completed_last_10s,
           (SELECT count(*) FROM processing_jobs WHERE state = 'processing')::int AS processing,
           (SELECT max(completed_at) FROM processing_jobs) AS last_completed_at,
           (SELECT count(*) FROM processing_jobs WHERE state = 'processing' AND locked_until < now())::int AS expired_leases`);
  return rows[0];
}
