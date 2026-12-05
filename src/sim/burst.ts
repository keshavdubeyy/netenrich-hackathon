// End-to-end burst simulation against real processes (compiled API, receiver and workers).
//
//   npm run build && DATABASE_URL=postgres://.../signalops_sim npm run simulate   (from the project root)
//
// Use a dedicated, migrated and seeded database: the simulation adds alerts to it.
// 1. CloudGrid sends BURST_SIZE alerts through POST /v1/alerts/batch (repetitive fingerprints),
//    and resends DUP_RATE of its batches (duplicate submissions).
// 2. NovaBank sends critical alerts during the burst through POST /v1/alerts.
// 3. Worker A is killed with SIGKILL mid-burst; worker B takes over (lease recovery).
// 4. Waits for the queue and outbox to drain, then reports from database rows only.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config';
import { createPool } from '../db/pool';
import { credentialsFileFor } from '../seed/seed';

const BURST_SIZE = Number(process.env.BURST_SIZE ?? 20_000);
const BATCH = 500;
const INGEST_CONCURRENCY = Number(process.env.INGEST_CONCURRENCY ?? 4);
const DUP_RATE = 0.1;
/** Pause between batches per ingest loop, to make a burst watchable on the dashboard. */
const INGEST_DELAY_MS = Number(process.env.INGEST_DELAY_MS ?? 0);
const NOVABANK_CRITICALS = 3;
const API_PORT = 3990;
const RECEIVER_PORT = 4100; // not 4190: fetch() blocks that port (WHATWG "bad ports")
const ROOT = process.cwd(); // run from the project root (npm run simulate)

const config = loadConfig();
const pool = createPool(config.databaseUrl, 4);
const keys = JSON.parse(readFileSync(credentialsFileFor(config.databaseUrl, path.join(ROOT, '.local')), 'utf8')) as Record<string, string>;
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function start(name: string, script: string, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'dist/src', script)], {
    env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => process.stderr.write(`[${name}] ${d}`));
  child.stdout?.on('data', (d) => {
    for (const line of String(d).trim().split('\n')) {
      if (/"level":"(warn|error)"|listening|started|stopping/.test(line)) console.log(`[${name}] ${line}`);
    }
  });
  children.push(child);
  return child;
}

async function waitFor(url: string) {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`${url} did not come up`);
}

const api = (p: string, key: string, body: unknown) => fetch(`http://127.0.0.1:${API_PORT}${p}`, {
  method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const SERVICES = ['k8s-control-plane', 'object-storage', 'edge-load-balancer', 'dns-resolver', 'block-storage'];
const TYPES = ['node_not_ready', 'disk_space_low', 'high_latency', 'error_rate_spike'];
function cloudgridAlert(runId: string, i: number) {
  const r = (i * 2654435761) % 100;
  return {
    event_id: `sim-${runId}-cg-${i}`,
    severity: r < 20 ? 'critical' : r < 70 ? 'warning' : 'info',
    service: `sim-${runId}-${SERVICES[i % SERVICES.length]}`,
    environment: 'production', region: i % 2 ? 'us-east-1' : 'eu-west-1',
    alert_type: TYPES[Math.floor(i / SERVICES.length) % TYPES.length],
    title: `burst alert ${i}`, occurred_at: new Date().toISOString(),
  };
}

async function main() {
  const runId = Date.now().toString(36);
  const workerEnv = {
    NOTIFY_WEBHOOK_URL: `http://127.0.0.1:${RECEIVER_PORT}/notify`, CRITICAL_WORKERS: '2', WORKER_CONCURRENCY: '6',
  };
  start('receiver', 'notifications/receiver.js', { RECEIVER_PORT: String(RECEIVER_PORT) });
  start('api', 'index.js', { PORT: String(API_PORT) });
  await waitFor(`http://127.0.0.1:${API_PORT}/ready`);
  // Drain anything already queued (e.g. seed jobs) so the measurement covers only this run.
  const warm = start('worker-warmup', 'workers/run.js', workerEnv);
  for (;;) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM processing_jobs WHERE state IN ('pending', 'processing')`);
    if (rows[0].n === 0) break;
    await sleep(200);
  }
  warm.kill('SIGTERM');
  await new Promise((r) => warm.once('exit', r));

  const t0 = (await pool.query(`SELECT clock_timestamp() AS t`)).rows[0].t as Date;
  let workerA: ChildProcess | null = start('worker-A', 'workers/run.js', workerEnv);
  let workerB: ChildProcess | null = null;

  const batches = Array.from({ length: Math.ceil(BURST_SIZE / BATCH) }, (_, b) =>
    Array.from({ length: Math.min(BATCH, BURST_SIZE - b * BATCH) }, (_, k) => cloudgridAlert(runId, b * BATCH + k)));
  const resend = batches.filter((_, b) => b % Math.round(1 / DUP_RATE) === 0);
  const queue = [...batches.map((alerts) => ({ alerts, dup: false })), ...resend.map((alerts) => ({ alerts, dup: true }))];
  const tally = { batches: 0, accepted: 0, duplicates: 0, errors: 0, submitted: 0 };
  const novaAt = new Set([0.2, 0.5, 0.8].map((f) => Math.floor(f * queue.length)));
  const nova: string[] = [];
  let sentBatches = 0;
  const crashAt = Math.floor(queue.length / 2);
  const ingestStart = Date.now();

  await Promise.all(Array.from({ length: INGEST_CONCURRENCY }, async () => {
    while (queue.length > 0) {
      const item = queue.shift()!;
      const n = sentBatches++;
      if (novaAt.has(n) && nova.length < NOVABANK_CRITICALS) {
        const id = `sim-${runId}-nova-${nova.length}`;
        nova.push(id);
        const res = await api('/v1/alerts', keys.novabank!, {
          event_id: id, severity: 'critical', service: 'card-authorization', environment: 'production',
          region: 'eu-west-1', alert_type: `sim_${runId}_auth_failure_${nova.length}`, title: 'card authorization failing',
          occurred_at: new Date().toISOString(),
        });
        if (res.status !== 202) throw new Error(`NovaBank alert not accepted: ${res.status}`);
      }
      if (n === crashAt && workerA && !workerB) {
        // Crash mid-burst: no graceful shutdown, leases are left behind.
        workerA.kill('SIGKILL');
        workerA = null;
        workerB = start('worker-B', 'workers/run.js', workerEnv);
        console.log(`[sim] killed worker-A with SIGKILL after ${n} batches; started worker-B`);
      }
      if (INGEST_DELAY_MS > 0) await sleep(INGEST_DELAY_MS);
      const res = await api('/v1/alerts/batch', keys.cloudgrid!, { alerts: item.alerts });
      tally.batches++;
      tally.submitted += item.alerts.length;
      if (res.status !== 202 && res.status !== 200) { tally.errors++; continue; }
      const body = (await res.json()) as { accepted: number; duplicates: number };
      tally.accepted += body.accepted;
      tally.duplicates += body.duplicates;
    }
  }));
  const ingestMs = Date.now() - ingestStart;
  if (!workerB) {
    workerA?.kill('SIGKILL');
    workerB = start('worker-B', 'workers/run.js', workerEnv);
    console.log('[sim] killed worker-A with SIGKILL after ingestion; started worker-B');
  }

  console.log(`[sim] ingestion done in ${ingestMs} ms; waiting for queue and outbox to drain (leases expire after 10 s)`);
  const drainStart = Date.now();
  for (;;) {
    const { rows } = await pool.query(`
      SELECT (SELECT count(*) FROM processing_jobs WHERE state IN ('pending', 'processing'))::int AS jobs,
             (SELECT count(*) FROM notification_outbox WHERE state = 'pending')::int AS outbox`);
    if (rows[0].jobs === 0 && rows[0].outbox === 0) break;
    if (Date.now() - drainStart > 180_000) throw new Error(`not drained after 180 s: ${JSON.stringify(rows[0])}`);
    await sleep(250);
  }

  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
  const cg = `(SELECT id FROM tenants WHERE slug = 'cloudgrid')`;
  const [recon] = await q(`
    SELECT count(*)::int AS alerts_accepted,
           count(*) FILTER (WHERE j.state = 'completed')::int AS completed,
           count(*) FILTER (WHERE j.state = 'pending')::int AS pending,
           count(*) FILTER (WHERE j.state = 'processing')::int AS processing,
           count(*) FILTER (WHERE j.state = 'dead')::int AS dead,
           count(*) FILTER (WHERE j.id IS NULL)::int AS without_job,
           count(*) FILTER (WHERE j.last_error = 'lease expired')::int AS recovered_after_crash,
           count(*) FILTER (WHERE j.attempts > 1)::int AS retried
    FROM alerts a LEFT JOIN processing_jobs j ON j.alert_id = a.id WHERE a.received_at >= $1`, [t0]);
  const [attach] = await q(`
    SELECT count(*)::int AS attached, count(DISTINCT e.alert_id)::int AS distinct_alerts
    FROM incident_events e JOIN alerts a ON a.id = e.alert_id
    WHERE e.event_type = 'alert_attached' AND a.received_at >= $1`, [t0]);
  const [grouping] = await q(`
    SELECT count(*)::int AS incidents, sum(alert_count)::int AS alert_count_sum,
           (SELECT count(DISTINCT fingerprint) FROM alerts WHERE tenant_id = ${cg} AND received_at >= $1)::int AS distinct_fingerprints
    FROM incidents WHERE tenant_id = ${cg} AND created_at >= $1`, [t0]);
  const [notifs] = await q(`
    SELECT count(*)::int AS notifications, count(DISTINCT o.incident_id)::int AS incidents_notified,
           max(per)::int AS max_per_incident,
           (SELECT count(*) FROM notification_outbox o2 JOIN notification_receipts r ON r.outbox_id = o2.id
             WHERE o2.created_at >= $1)::int AS delivered
    FROM notification_outbox o
    JOIN (SELECT incident_id, count(*) AS per FROM notification_outbox WHERE created_at >= $1 GROUP BY 1) c USING (incident_id)
    WHERE o.created_at >= $1`, [t0]);
  const novabank = await q(`
    SELECT a.event_id,
           round(extract(epoch FROM j.completed_at - a.received_at) * 1000)::int AS ingest_to_processed_ms,
           round(extract(epoch FROM r.received_at - a.received_at) * 1000)::int AS ingest_to_delivered_ms,
           (SELECT count(*) FROM processing_jobs cj JOIN alerts ca ON ca.id = cj.alert_id
             WHERE cj.tenant_id = ${cg} AND ca.received_at < a.received_at AND ca.received_at >= $2
               AND cj.completed_at > j.completed_at)::int AS cloudgrid_backlog_still_queued
    FROM alerts a JOIN processing_jobs j ON j.alert_id = a.id
    LEFT JOIN notification_outbox o ON o.alert_id = a.id
    LEFT JOIN notification_receipts r ON r.outbox_id = o.id
    WHERE a.event_id = ANY($1) ORDER BY a.received_at`, [nova, t0]);
  const latency = await q(`
    SELECT o.payload->>'severity' AS severity, count(*)::int AS n,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM r.received_at - a.received_at)) * 1000)::int AS p50_ms,
           round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM r.received_at - a.received_at)) * 1000)::int AS p95_ms,
           round(max(extract(epoch FROM r.received_at - a.received_at)) * 1000)::int AS max_ms
    FROM notification_outbox o JOIN notification_receipts r ON r.outbox_id = o.id JOIN alerts a ON a.id = o.alert_id
    WHERE a.received_at >= $1 GROUP BY 1 ORDER BY 1`, [t0]);
  const [drain] = await q(`
    SELECT round(extract(epoch FROM max(j.completed_at) - $1::timestamptz) * 1000)::int AS first_ingest_to_last_processed_ms
    FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id WHERE a.received_at >= $1`, [t0]);

  const uniqueSubmitted = BURST_SIZE + nova.length;
  const report = {
    run_id: runId,
    burst: { cloudgrid_alerts: BURST_SIZE, batches_sent: tally.batches, alerts_submitted_incl_resends: tally.submitted,
      accepted: tally.accepted, reported_duplicates: tally.duplicates, http_errors: tally.errors, ingest_ms: ingestMs,
      ingest_alerts_per_s: Math.round((tally.submitted / ingestMs) * 1000) },
    reconciliation: { unique_submitted: uniqueSubmitted, ...recon,
      balanced: recon.alerts_accepted === uniqueSubmitted && recon.completed + recon.pending + recon.processing + recon.dead === recon.alerts_accepted && recon.without_job === 0 },
    exactly_once: { ...attach, ok: attach.attached === recon.completed && attach.distinct_alerts === attach.attached },
    grouping: { ...grouping, ok: grouping.incidents === grouping.distinct_fingerprints && grouping.alert_count_sum === BURST_SIZE },
    notifications: notifs,
    novabank_during_burst: novabank,
    notification_latency_ms: latency,
    drain,
  };
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((err) => {
    console.error('[sim] failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
    await sleep(500);
    await pool.end();
  });
