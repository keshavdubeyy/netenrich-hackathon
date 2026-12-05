// Worker process:
//   CRITICAL_WORKERS loops that only take critical jobs (reserved capacity, default 2)
//   WORKER_CONCURRENCY loops that take any job, critical first (default 4)
//   DISPATCHERS notification dispatcher loops (default 1) -> NOTIFY_WEBHOOK_URL
//   a lease-recovery timer
//   npm run worker
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { loadConfig } from '../config';
import { createPool } from '../db/pool';
import { dispatchBatch } from '../notifications/dispatcher';
import { processNext, recoverExpiredLeases, type WorkerOptions } from './processor';

function intEnv(name: string, fallback: number, min = 0): number {
  const v = Number.parseInt(process.env[name] ?? String(fallback), 10);
  if (!Number.isInteger(v) || v < min) throw new Error(`${name} must be an integer >= ${min}`);
  return v;
}

const config = loadConfig();
const general = intEnv('WORKER_CONCURRENCY', 4, 1);
const critical = intEnv('CRITICAL_WORKERS', 2);
const dispatchers = intEnv('DISPATCHERS', 1);
const webhookUrl = process.env.NOTIFY_WEBHOOK_URL ?? 'http://127.0.0.1:4100/notify';
const IDLE_SLEEP_MS = 50;
const RECOVERY_INTERVAL_MS = 2_000;

const pool = createPool(config.databaseUrl, general + critical + dispatchers + 1);
// Unique per process start, so a restarted worker never mistakes an old lease for its own.
const processId = `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`;
let stopping = false;

const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level, msg, ...extra }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms + Math.random() * ms));

async function workLoop(opts: WorkerOptions) {
  while (!stopping) {
    try {
      const outcome = await processNext(pool, opts);
      if (outcome.kind === 'idle') await sleep(IDLE_SLEEP_MS);
      else if (outcome.kind !== 'completed') {
        log('warn', `job ${outcome.kind}`, { jobId: outcome.job.jobId, error: 'error' in outcome ? outcome.error : undefined });
      }
    } catch (err) {
      log('error', 'worker loop error', { err: (err as Error).message });
      await sleep(1_000);
    }
  }
}

async function dispatchLoop() {
  while (!stopping) {
    try {
      const { sent, failed } = await dispatchBatch(pool, { webhookUrl });
      if (failed > 0) log('warn', 'notification delivery failed', { failed });
      if (sent + failed === 0) await sleep(IDLE_SLEEP_MS);
    } catch (err) {
      log('error', 'dispatcher error', { err: (err as Error).message });
      await sleep(1_000);
    }
  }
}

const recovery = setInterval(() => {
  recoverExpiredLeases(pool)
    .then((n) => n > 0 && log('warn', 'recovered expired leases', { count: n }))
    .catch((err) => log('error', 'lease recovery failed', { err: (err as Error).message }));
}, RECOVERY_INTERVAL_MS);

const loops = [
  ...Array.from({ length: critical }, (_, i) => workLoop({ workerId: `${processId}-c${i}`, lane: 'critical' })),
  ...Array.from({ length: general }, (_, i) => workLoop({ workerId: `${processId}-g${i}`, lane: 'all' })),
  ...Array.from({ length: dispatchers }, () => dispatchLoop()),
];
log('info', 'worker started', { processId, critical, general, dispatchers, webhookUrl });

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log('info', 'worker stopping', { signal });
  clearInterval(recovery);
  // Let in-flight jobs finish; anything interrupted is recovered after its lease expires.
  await Promise.allSettled(loops);
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
