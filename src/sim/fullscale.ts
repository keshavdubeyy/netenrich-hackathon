// Full-scale workload from the problem statement, through the real HTTP API and real processes.
//
//   npm run build && DATABASE_URL=postgres://.../signalops_full npm run simulate:full   (from the project root)
//
// Timeline
//   baseline  BASELINE_S (60 s): normal traffic only (~500 alerts/min across customers) + quiet criticals
//   burst     BURST_S (300 s):   CloudGrid sends BURST_ALERTS (200,000) paced evenly (~667/s) in batches,
//                                 while normal traffic and quiet-customer criticals continue
//   drain     until queue and outbox are empty (max DRAIN_TIMEOUT_S)
// Faults: DUP_RATE of CloudGrid batches are resent; worker process 2 is SIGKILLed at burst midpoint and
// restarted RESTART_AFTER_S later. Everything reported is read back from database rows, except the
// queue-depth samples (taken from the database every second during the run) and HTTP tallies.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config';
import { createPool } from '../db/pool';
import { credentialsFileFor } from '../seed/seed';

const env = (k: string, d: number) => Number(process.env[k] ?? d);
const BASELINE_S = env('BASELINE_S', 60);
const BURST_S = env('BURST_S', 300);
const BURST_ALERTS = env('BURST_ALERTS', 200_000);
const BATCH = env('BURST_BATCH', 50);
const NORMAL_PER_MIN = env('NORMAL_PER_MIN', 500);
const QUIET_CRITICAL_EVERY_MS = env('QUIET_CRITICAL_EVERY_MS', 2_000);
const DUP_RATE = env('DUP_RATE', 0.05);
const RESTART_AFTER_S = env('RESTART_AFTER_S', 10);
const DRAIN_TIMEOUT_S = env('DRAIN_TIMEOUT_S', 600);
const API_PORT = 3991;
const RECEIVER_PORT = 4101;
const ROOT = process.cwd();

const config = loadConfig();
const pool = createPool(config.databaseUrl, 6);
const keys = JSON.parse(readFileSync(credentialsFileFor(config.databaseUrl, path.join(ROOT, '.local')), 'utf8')) as Record<string, string>;
const children = new Set<ChildProcess>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(`[full ${new Date().toISOString().slice(11, 19)}] ${msg}`);

function start(name: string, script: string, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--no-deprecation', path.join(ROOT, 'dist/src', script)], {
    env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => process.stderr.write(`[${name}] ${d}`));
  child.stdout?.on('data', (d) => {
    for (const line of String(d).trim().split('\n')) if (/"level":"(warn|error)"/.test(line)) console.log(`[${name}] ${line}`);
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

async function waitFor(url: string) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).status < 500) return; } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error(`${url} did not come up`);
}

const post = (p: string, key: string, body: unknown) => fetch(`http://127.0.0.1:${API_PORT}${p}`, {
  method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const tally = {
  burst: { batches: 0, resent_batches: 0, alerts_sent: 0, accepted: 0, duplicates: 0, http_errors: 0 },
  normal: { sent: 0, accepted: 0, duplicates: 0, http_errors: 0 },
  quiet_critical: { sent: 0, accepted: 0, grouped_into_existing: 0, http_errors: 0 },
  dup_singles: { sent: 0, duplicates: 0 },
};
const acked = new Set<string>(); // event ids the API acknowledged (202 or 200) as stored

async function main() {
  const run = Date.now().toString(36);
  const P = `fs-${run}`;
  const { rows: tenantRows } = await pool.query<{ slug: string }>(`SELECT slug FROM tenants ORDER BY slug`);
  const quietSlugs = ['novabank', 'medicore', 'swiftcart', 'translink'];
  const normalSlugs = tenantRows.map((t) => t.slug).filter((s) => s !== 'cloudgrid');
  const quietPool = [...quietSlugs, ...normalSlugs.filter((s) => !quietSlugs.includes(s)).slice(0, 20)];
  const workerEnv = { NOTIFY_WEBHOOK_URL: `http://127.0.0.1:${RECEIVER_PORT}/notify`, CRITICAL_WORKERS: '2', WORKER_CONCURRENCY: '6' };

  start('receiver', 'notifications/receiver.js', { RECEIVER_PORT: String(RECEIVER_PORT) });
  start('api', 'index.js', { PORT: String(API_PORT) });
  await waitFor(`http://127.0.0.1:${API_PORT}/ready`);
  const w1 = start('worker-1', 'workers/run.js', workerEnv);
  let w2: ChildProcess | null = start('worker-2', 'workers/run.js', workerEnv);
  void w1;

  // Drain pre-existing work (seed jobs) so the measurement covers only this run.
  log('draining pre-existing jobs');
  for (;;) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM processing_jobs WHERE state IN ('pending', 'processing')`);
    if (rows[0].n === 0) break;
    await sleep(250);
  }

  const dbNow = async () => (await pool.query(`SELECT clock_timestamp() AS t`)).rows[0].t as Date;
  const t0 = await dbNow();
  let phase: 'baseline' | 'burst' | 'drain' = 'baseline';
  let stopNormal = false;
  const samples: Array<{ s: number; phase: string; pending: number; pending_cloudgrid: number; pending_critical: number;
    processing: number; outbox_pending: number }> = [];
  const t0ms = Date.now();

  // 1 s queue-depth sampler.
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const { rows } = await pool.query(`
        SELECT count(*) FILTER (WHERE j.state = 'pending')::int AS pending,
               count(*) FILTER (WHERE j.state = 'pending' AND j.tenant_id = (SELECT id FROM tenants WHERE slug = 'cloudgrid'))::int AS pending_cloudgrid,
               count(*) FILTER (WHERE j.state = 'pending' AND j.priority = 0)::int AS pending_critical,
               count(*) FILTER (WHERE j.state = 'processing')::int AS processing,
               (SELECT count(*) FROM notification_outbox WHERE state = 'pending')::int AS outbox_pending
        FROM processing_jobs j WHERE j.state IN ('pending', 'processing')`);
      samples.push({ s: Math.round((Date.now() - t0ms) / 1000), phase, ...rows[0] });
      await sleep(1000);
    }
  })();

  // Normal traffic: ~NORMAL_PER_MIN alerts/min from random non-CloudGrid customers, single requests.
  let nseq = 0;
  const sevPick = (r: number) => (r < 0.1 ? 'critical' : r < 0.6 ? 'warning' : 'info');
  const normal = (async () => {
    const intervalMs = 60_000 / NORMAL_PER_MIN;
    let next = Date.now();
    while (!stopNormal) {
      next += intervalMs;
      const i = ++nseq;
      const slug = normalSlugs[(i * 7919) % normalSlugs.length]!;
      const id = `${P}-n-${i}`;
      void post('/v1/alerts', keys[slug]!, {
        event_id: id, severity: sevPick(((i * 2654435761) % 1000) / 1000), service: `svc-${i % 6}`,
        environment: i % 5 === 0 ? 'staging' : 'production', alert_type: `type_${i % 9}`, title: `normal alert ${i}`,
        occurred_at: new Date().toISOString(),
      }).then(async (r) => {
        tally.normal.sent++;
        if (r.status === 202) { tally.normal.accepted++; acked.add(id); }
        else if (r.status === 200) { tally.normal.duplicates++; acked.add(id); }
        else tally.normal.http_errors++;
        await r.arrayBuffer();
      }).catch(() => { tally.normal.http_errors++; });
      const wait = next - Date.now();
      if (wait > 0) await sleep(wait);
    }
  })();

  // Quiet-customer criticals: alternately a NEW incident (unique alert_type) and a critical that
  // groups into that customer's already-notified incident (same fingerprint as its first one).
  let qseq = 0;
  let stopQuiet = false;
  const quiet = (async () => {
    while (!stopQuiet) {
      const i = ++qseq;
      const slug = quietPool[i % quietPool.length]!;
      const repeat = i % 2 === 0 && i > quietPool.length * 2;
      const id = `${P}-q-${i}`;
      const body = {
        event_id: id, severity: 'critical', service: 'core-api', environment: 'production',
        alert_type: repeat ? `${P}_quiet_first_${slug}` : i <= quietPool.length ? `${P}_quiet_first_${slug}` : `${P}_quiet_${i}`,
        title: repeat ? `core-api failing (repeat)` : `core-api failing`, occurred_at: new Date().toISOString(),
      };
      try {
        const r = await post('/v1/alerts', keys[slug]!, body);
        tally.quiet_critical.sent++;
        if (r.status === 202) { tally.quiet_critical.accepted++; acked.add(id); if (repeat) tally.quiet_critical.grouped_into_existing++; }
        else tally.quiet_critical.http_errors++;
        await r.arrayBuffer();
        // Occasionally deliver the same alert twice (sender retry).
        if (i % 10 === 0) {
          const d = await post('/v1/alerts', keys[slug]!, body);
          tally.dup_singles.sent++;
          if (d.status === 200) tally.dup_singles.duplicates++;
          await d.arrayBuffer();
        }
      } catch { tally.quiet_critical.http_errors++; }
      await sleep(QUIET_CRITICAL_EVERY_MS);
    }
  })();

  log(`baseline: ${BASELINE_S}s of normal traffic`);
  await sleep(BASELINE_S * 1000);

  // Burst: CloudGrid, paced to BURST_ALERTS over BURST_S.
  phase = 'burst';
  const tBurst = await dbNow();
  log(`burst: ${BURST_ALERTS} CloudGrid alerts over ${BURST_S}s (~${Math.round(BURST_ALERTS / BURST_S)}/s), batches of ${BATCH}`);
  const SERVICES = Array.from({ length: 50 }, (_, k) => `cg-svc-${k}`);
  const TYPES = ['node_not_ready', 'disk_space_low', 'high_latency', 'error_rate_spike'];
  const cg = (i: number) => {
    const r = (i * 2654435761) % 100;
    return {
      event_id: `${P}-cg-${i}`, severity: r < 20 ? 'critical' : r < 70 ? 'warning' : 'info',
      service: SERVICES[i % SERVICES.length], environment: 'production', region: i % 2 ? 'us-east-1' : 'eu-west-1',
      alert_type: TYPES[Math.floor(i / SERVICES.length) % TYPES.length], title: `cloudgrid alert ${i}`,
      occurred_at: new Date().toISOString(),
    };
  };
  const burstStartMs = Date.now();
  let sent = 0;
  const inflight = new Set<Promise<void>>();
  let killed = false;
  let restartedAt: number | null = null;
  const sendBatch = (alerts: ReturnType<typeof cg>[], resend: boolean) => {
    const p = (async () => {
      try {
        const r = await post('/v1/alerts/batch', keys.cloudgrid!, { alerts });
        tally.burst.batches++;
        if (resend) tally.burst.resent_batches++;
        tally.burst.alerts_sent += alerts.length;
        if (r.status !== 202 && r.status !== 200) { tally.burst.http_errors++; await r.arrayBuffer(); return; }
        const b = (await r.json()) as { accepted: number; duplicates: number };
        tally.burst.accepted += b.accepted;
        tally.burst.duplicates += b.duplicates;
        for (const a of alerts) acked.add(a.event_id);
      } catch { tally.burst.http_errors++; }
    })();
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  };
  let batchNo = 0;
  while (sent < BURST_ALERTS) {
    const elapsed = (Date.now() - burstStartMs) / 1000;
    const due = Math.min(BURST_ALERTS, Math.floor((elapsed / BURST_S) * BURST_ALERTS));
    while (sent + BATCH <= due || (due === BURST_ALERTS && sent < due)) {
      const n = Math.min(BATCH, BURST_ALERTS - sent);
      const alerts = Array.from({ length: n }, (_, k) => cg(sent + k));
      sendBatch(alerts, false);
      if (++batchNo % Math.round(1 / DUP_RATE) === 0) sendBatch(alerts, true);
      sent += n;
    }
    if (!killed && elapsed >= BURST_S / 2) {
      killed = true;
      w2?.kill('SIGKILL');
      w2 = null;
      log(`controlled failure: worker-2 SIGKILLed at burst t=${Math.round(elapsed)}s; restart in ${RESTART_AFTER_S}s`);
      setTimeout(() => { w2 = start('worker-2b', 'workers/run.js', workerEnv); restartedAt = Date.now(); log('worker-2 restarted'); },
        RESTART_AFTER_S * 1000);
    }
    await sleep(20);
  }
  await Promise.all(inflight);
  const burstSendSeconds = (Date.now() - burstStartMs) / 1000;
  const tBurstEnd = await dbNow();
  phase = 'drain';
  stopNormal = true;
  stopQuiet = true;
  await Promise.all([normal, quiet]);
  log(`burst sent in ${burstSendSeconds.toFixed(1)}s; draining`);

  const drainStart = Date.now();
  for (;;) {
    const { rows } = await pool.query(`
      SELECT (SELECT count(*) FROM processing_jobs WHERE state IN ('pending', 'processing'))::int AS jobs,
             (SELECT count(*) FROM notification_outbox WHERE state = 'pending')::int AS outbox`);
    if (rows[0].jobs === 0 && rows[0].outbox === 0) break;
    if (Date.now() - drainStart > DRAIN_TIMEOUT_S * 1000) { log(`drain timeout: ${JSON.stringify(rows[0])}`); break; }
    await sleep(500);
  }
  sampling = false;
  await sampler;
  log('drained; computing report from the database');

  // ---------------------------------------------------------------- report (database only)
  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
  const like = `${P}-%`;
  const groupSql = (alias: string) => `CASE WHEN ${alias}.tenant_id = (SELECT id FROM tenants WHERE slug = 'cloudgrid') THEN 'cloudgrid (bursting)' ELSE 'other customers' END`;
  const phaseSql = (col: string) => `CASE WHEN ${col} < $2 THEN 'baseline' WHEN ${col} < $3 THEN 'burst' ELSE 'drain' END`;
  const pct = (expr: string) => `count(*)::int AS n,
      round((percentile_cont(0.5) WITHIN GROUP (ORDER BY ${expr}))::numeric, 0)::int AS p50_ms,
      round((percentile_cont(0.95) WITHIN GROUP (ORDER BY ${expr}))::numeric, 0)::int AS p95_ms,
      round((percentile_cont(0.99) WITHIN GROUP (ORDER BY ${expr}))::numeric, 0)::int AS p99_ms,
      round(max(${expr})::numeric, 0)::int AS max_ms,
      count(*) FILTER (WHERE ${expr} > 30000)::int AS over_30s`;
  const msOf = (e: string) => `(extract(epoch FROM (${e})) * 1000)`;
  const P3 = [like, tBurst, tBurstEnd];

  // Lost = acknowledged by the API but not in the database.
  const ackedIds = [...acked];
  const [lost] = await q(`SELECT count(*)::int AS acked, count(*) FILTER (WHERE a.id IS NULL)::int AS lost
    FROM unnest($1::text[]) AS e(event_id) LEFT JOIN alerts a ON a.event_id = e.event_id`, [ackedIds]);

  const [recon] = await q(`
    SELECT count(*)::int AS stored, count(DISTINCT (a.tenant_id, a.event_id))::int AS distinct_events,
           count(*) FILTER (WHERE j.state = 'completed')::int AS processed,
           count(*) FILTER (WHERE j.state = 'pending')::int AS pending,
           count(*) FILTER (WHERE j.state = 'processing')::int AS processing,
           count(*) FILTER (WHERE j.state = 'dead')::int AS failed_dead,
           count(*) FILTER (WHERE j.id IS NULL)::int AS without_job,
           count(*) FILTER (WHERE j.last_error = 'lease expired')::int AS recovered_after_worker_kill,
           count(*) FILTER (WHERE j.attempts > 1)::int AS attempted_more_than_once
    FROM alerts a LEFT JOIN processing_jobs j ON j.alert_id = a.id WHERE a.event_id LIKE $1`, [like]);
  const [once] = await q(`
    SELECT count(*)::int AS alert_attached_events, count(DISTINCT e.alert_id)::int AS distinct_alerts_attached
    FROM incident_events e JOIN alerts a ON a.id = e.alert_id WHERE e.event_type = 'alert_attached' AND a.event_id LIKE $1`, [like]);

  const ingestPerSec = await q(`
    SELECT ${phaseSql('date_trunc(\'second\', received_at)')} AS phase,
           round(avg(n))::int AS avg_per_s, max(n)::int AS max_per_s, min(n)::int AS min_per_s, count(*)::int AS seconds
    FROM (SELECT date_trunc('second', received_at) AS sec, count(*) AS n, min(received_at) AS received_at
          FROM alerts WHERE event_id LIKE $1 GROUP BY 1) s GROUP BY 1 ORDER BY 1`, P3);
  const processPerSec = await q(`
    SELECT ${phaseSql('sec')} AS phase,
           round(avg(n))::int AS avg_per_s, max(n)::int AS max_per_s, count(*)::int AS seconds
    FROM (SELECT date_trunc('second', j.completed_at) AS sec, count(*) AS n
          FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id WHERE a.event_id LIKE $1 AND j.completed_at IS NOT NULL GROUP BY 1) s
    GROUP BY 1 ORDER BY 1`, P3);
  const [span] = await q(`
    SELECT round(${msOf('max(j.completed_at) - $2::timestamptz')})::int AS burst_start_to_last_processed_ms,
           round(${msOf('max(j.completed_at) - $3::timestamptz')})::int AS burst_end_to_last_processed_ms
    FROM processing_jobs j JOIN alerts a ON a.id = j.alert_id WHERE a.event_id LIKE $1`, P3);

  const processingLatency = await q(`
    SELECT ${groupSql('a')} AS customers, ${phaseSql('a.received_at')} AS phase, a.severity, ${pct(msOf('j.completed_at - a.received_at'))}
    FROM alerts a JOIN processing_jobs j ON j.alert_id = a.id
    WHERE a.event_id LIKE $1 AND j.state = 'completed' GROUP BY 1, 2, 3 ORDER BY 1, 2, min(j.priority)`, P3);

  const notificationLatency = await q(`
    SELECT ${groupSql('o')} AS customers, ${phaseSql('a.received_at')} AS phase, o.payload->>'severity' AS severity,
           ${pct(msOf('r.received_at - a.received_at'))}
    FROM notification_outbox o JOIN notification_receipts r ON r.outbox_id = o.id JOIN alerts a ON a.id = o.alert_id
    WHERE a.event_id LIKE $1 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, P3);

  // Every critical alert must be covered by a delivered critical-level page for its incident.
  // coverage = max(0, delivery of the incident's critical notification - this alert's ingest time).
  const coverage = await q(`
    WITH crit AS (
      SELECT a.id, a.tenant_id, a.received_at, e.incident_id
      FROM alerts a JOIN incident_events e ON e.alert_id = a.id AND e.event_type = 'alert_attached'
      WHERE a.event_id LIKE $1 AND a.severity = 'critical'
    ), page AS (
      SELECT o.incident_id, min(r.received_at) AS delivered_at
      FROM notification_outbox o JOIN notification_receipts r ON r.outbox_id = o.id
      WHERE o.payload->>'severity' = 'critical' GROUP BY 1
    )
    SELECT ${groupSql('c')} AS customers, ${phaseSql('c.received_at')} AS phase,
           count(*) FILTER (WHERE p.delivered_at IS NULL)::int AS not_covered,
           count(*) FILTER (WHERE p.delivered_at <= c.received_at)::int AS already_paged_before_arrival,
           ${pct(`greatest(0, ${msOf('p.delivered_at - c.received_at')})`)}
    FROM crit c LEFT JOIN page p ON p.incident_id = c.incident_id
    GROUP BY 1, 2 ORDER BY 1, 2`, P3);

  const [grouping] = await q(`
    SELECT count(DISTINCT e.incident_id)::int AS incidents_touched,
           (SELECT count(*) FROM incidents i WHERE i.created_at >= $2)::int AS incidents_created,
           (SELECT count(*) FROM incidents i WHERE i.created_at >= $2 AND i.tenant_id = (SELECT id FROM tenants WHERE slug = 'cloudgrid'))::int AS cloudgrid_incidents,
           (SELECT count(DISTINCT fingerprint) FROM alerts WHERE event_id LIKE $1 AND tenant_id = (SELECT id FROM tenants WHERE slug = 'cloudgrid'))::int AS cloudgrid_distinct_fingerprints,
           (SELECT sum(alert_count)::int FROM incidents WHERE tenant_id = (SELECT id FROM tenants WHERE slug = 'cloudgrid') AND created_at >= $2) AS cloudgrid_alert_count_sum,
           (SELECT count(*) FROM alerts WHERE event_id LIKE $1 AND tenant_id = (SELECT id FROM tenants WHERE slug = 'cloudgrid'))::int AS cloudgrid_alerts
    FROM incident_events e JOIN alerts a ON a.id = e.alert_id WHERE e.event_type = 'alert_attached' AND a.event_id LIKE $1`, [like, t0]);
  const [notifs] = await q(`
    SELECT count(*)::int AS queued, count(r.outbox_id)::int AS delivered,
           count(*) FILTER (WHERE o.state = 'dead')::int AS dead,
           (SELECT max(n) FROM (SELECT count(*) AS n FROM notification_outbox WHERE created_at >= $1 GROUP BY incident_id) x)::int AS max_per_incident,
           (SELECT count(*) FROM (SELECT incident_id, payload->>'severity' FROM notification_outbox WHERE created_at >= $1
              GROUP BY 1, 2 HAVING count(*) > 1) d)::int AS repeated_same_severity,
           coalesce(sum(r.delivery_count - 1), 0)::int AS redeliveries,
           count(*) FILTER (WHERE o.tenant_id = (SELECT id FROM tenants WHERE slug = 'cloudgrid'))::int AS cloudgrid
    FROM notification_outbox o LEFT JOIN notification_receipts r ON r.outbox_id = o.id WHERE o.created_at >= $1`, [t0]);

  const maxOf = (k: keyof (typeof samples)[number], ph?: string) =>
    Math.max(0, ...samples.filter((s) => !ph || s.phase === ph).map((s) => Number(s[k])));
  const report = {
    run: P,
    config: { BASELINE_S, BURST_S, BURST_ALERTS, BATCH, NORMAL_PER_MIN, QUIET_CRITICAL_EVERY_MS, DUP_RATE,
      workers: '2 processes x (2 critical + 6 general loops + 1 dispatcher)', worker_kill: 'worker-2 SIGKILL at burst midpoint',
      restart_after_s: RESTART_AFTER_S, host: 'single machine, local PostgreSQL 16' },
    http: tally,
    burst_send_seconds: Number(burstSendSeconds.toFixed(1)),
    lost,
    reconciliation: { ...recon, unique_acked: lost.acked, duplicates_prevented: recon.stored === recon.distinct_events },
    exactly_once: { ...once, ok: once.alert_attached_events === recon.processed && once.distinct_alerts_attached === once.alert_attached_events },
    throughput: { ingest_per_second: ingestPerSec, processing_per_second: processPerSec, ...span },
    max_queue_depth: {
      pending_total: maxOf('pending'), pending_cloudgrid: maxOf('pending_cloudgrid'), pending_critical: maxOf('pending_critical'),
      outbox_pending: maxOf('outbox_pending'), pending_total_baseline: maxOf('pending', 'baseline'),
    },
    processing_latency_ms: processingLatency,
    notification_latency_ms: notificationLatency,
    critical_alert_coverage_ms: coverage,
    grouping,
    notifications: notifs,
    worker_recovery: { killed_at_burst_s: BURST_S / 2, restarted: restartedAt !== null, recovered_jobs: recon.recovered_after_worker_kill },
    queue_samples: samples,
  };
  mkdirSync(path.join(ROOT, 'docs/benchmarks'), { recursive: true });
  const out = path.join(ROOT, 'docs/benchmarks', `fullscale-${run}.json`);
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  const { queue_samples, ...summary } = report;
  void queue_samples;
  console.log(JSON.stringify(summary, null, 2));
  log(`full report (with per-second queue samples) written to ${path.relative(ROOT, out)}`);
}

main()
  .catch((err) => { console.error('[full] failed:', err); process.exitCode = 1; })
  .finally(async () => {
    for (const c of children) c.kill('SIGTERM');
    await sleep(1500);
    await pool.end();
  });
