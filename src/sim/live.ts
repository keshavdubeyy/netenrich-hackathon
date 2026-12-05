// In-process traffic simulator behind the dashboard's Simulator tab (admin token + ENABLE_SIMULATOR=1).
//
// Alerts go through validateAlert + ingestAlert/ingestBatch: the same validation and the same
// transaction as POST /v1/alerts(/batch), without the HTTP/API-key step. Everything they cause
// (jobs, incidents, notifications) is real and comes from the real workers.
// "Worker failure" is simulated by leasing jobs under a fake worker id and never finishing them:
// exactly the database state a crashed worker leaves behind. Lease recovery then reclaims them.
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { ingestAlert, ingestBatch, validateAlert, type ValidAlert } from '../services/ingest';
import { claimJob } from '../workers/processor';

type Sev = 'critical' | 'warning' | 'info';
interface Storm { tenant: string; total: number; sent: number; perSecond: number; startedAt: string }
export interface SimState {
  normal: { running: boolean; perMinute: number; sent: number };
  storm: Storm | null;
  log: Array<{ at: string; action: string; detail: string }>;
}

const SERVICES = Array.from({ length: 50 }, (_, k) => `storm-svc-${k}`);
const TYPES = ['node_not_ready', 'disk_space_low', 'high_latency', 'error_rate_spike'];

export function createSimulator(pool: Pool) {
  const run = randomBytes(3).toString('hex');
  let seq = 0;
  const state: SimState = { normal: { running: false, perMinute: 500, sent: 0 }, storm: null, log: [] };
  let normalTimer: NodeJS.Timeout | null = null;
  let stormTimer: NodeJS.Timeout | null = null;
  const tenantIds = new Map<string, string>();
  let allSlugs: string[] = [];

  const note = (action: string, detail: string) => {
    state.log.unshift({ at: new Date().toISOString(), action, detail });
    state.log.length = Math.min(state.log.length, 30);
  };
  async function tenantId(slug: string): Promise<string> {
    const cached = tenantIds.get(slug);
    if (cached) return cached;
    const { rows } = await pool.query(`SELECT id FROM tenants WHERE slug = $1`, [slug]);
    if (!rows[0]) throw Object.assign(new Error(`unknown customer ${slug}`), { status: 422 });
    tenantIds.set(slug, rows[0].id);
    return rows[0].id;
  }
  async function slugs() {
    if (allSlugs.length === 0) allSlugs = (await pool.query(`SELECT slug FROM tenants ORDER BY slug`)).rows.map((r) => r.slug);
    return allSlugs;
  }
  function alert(p: { severity: Sev; service: string; type: string; title: string }): ValidAlert {
    const v = validateAlert({
      event_id: `ui-${run}-${++seq}`, severity: p.severity, service: p.service, environment: 'production',
      alert_type: p.type, title: p.title, occurred_at: new Date().toISOString(), source: 'dashboard-simulator',
    });
    if (!v.ok) throw new Error(v.errors.join('; '));
    return v.alert;
  }
  const sevOf = (i: number): Sev => { const r = (i * 2654435761) % 100; return r < 20 ? 'critical' : r < 70 ? 'warning' : 'info'; };

  async function normalTick() {
    try {
      const all = (await slugs()).filter((s) => s !== state.storm?.tenant);
      const i = ++seq;
      const slug = all[(i * 7919) % all.length]!;
      const r = (i * 2654435761) % 100;
      await ingestAlert(pool, await tenantId(slug), alert({
        severity: r < 10 ? 'critical' : r < 60 ? 'warning' : 'info', service: `svc-${i % 6}`, type: `type_${i % 9}`, title: `normal alert ${i}`,
      }));
      state.normal.sent++;
    } catch (err) { note('normal traffic error', (err as Error).message); }
  }

  return {
    state,
    setNormal(on: boolean, perMinute = state.normal.perMinute) {
      if (normalTimer) clearInterval(normalTimer);
      normalTimer = null;
      state.normal.running = on;
      state.normal.perMinute = Math.min(6000, Math.max(10, perMinute));
      if (on) normalTimer = setInterval(() => void normalTick(), 60_000 / state.normal.perMinute);
      note('normal traffic', on ? `on at ${state.normal.perMinute}/min` : 'off');
    },
    async startStorm(slug: string, total: number, perSecond: number) {
      if (stormTimer) clearInterval(stormTimer);
      const id = await tenantId(slug);
      const storm: Storm = { tenant: slug, total: Math.min(250_000, Math.max(1, total)), sent: 0,
        perSecond: Math.min(5000, Math.max(1, perSecond)), startedAt: new Date().toISOString() };
      state.storm = storm;
      const tickMs = 100;
      const perTick = Math.max(1, Math.round((storm.perSecond * tickMs) / 1000));
      let busy = false;
      stormTimer = setInterval(() => {
        if (busy) return; // never queue up ticks: the storm slows down instead
        if (storm.sent >= storm.total) { clearInterval(stormTimer!); stormTimer = null; note('storm finished', `${storm.sent} alerts from ${slug}`); return; }
        busy = true;
        const n = Math.min(perTick, storm.total - storm.sent);
        const batch = Array.from({ length: n }, (_, k) => {
          const i = storm.sent + k;
          return alert({ severity: sevOf(i), service: SERVICES[i % SERVICES.length]!, type: TYPES[Math.floor(i / SERVICES.length) % TYPES.length]!, title: `storm alert ${i}` });
        });
        ingestBatch(pool, id, batch).then(() => { storm.sent += n; })
          .catch((err) => note('storm error', (err as Error).message)).finally(() => { busy = false; });
      }, tickMs);
      note('alert storm', `${storm.total} alerts from ${slug} at ${storm.perSecond}/s`);
    },
    stopStorm() {
      if (stormTimer) clearInterval(stormTimer);
      stormTimer = null;
      if (state.storm) note('storm stopped', `${state.storm.sent}/${state.storm.total} sent`);
    },
    async critical(slug: string) {
      const r = await ingestAlert(pool, await tenantId(slug), alert({
        severity: 'critical', service: 'core-api', type: `outage_${run}_${seq + 1}`, title: `${slug}: core-api outage`,
      }));
      note('critical alert', `${slug} → ${r.status}`);
      return r;
    },
    async duplicate(slug: string, times: number) {
      const a = alert({ severity: 'critical', service: 'payments', type: `dup_${run}_${seq + 1}`, title: `${slug}: duplicate delivery test` });
      const id = await tenantId(slug);
      const results = [];
      for (let k = 0; k <= times; k++) results.push((await ingestAlert(pool, id, a)).status);
      note('duplicate delivery', `${slug}: same event sent ${times + 1}x → ${results.join(', ')}`);
      return { event_id: a.eventId, results };
    },
    async workerFailure(jobs: number) {
      const workerId = `simulated-crash-${randomBytes(3).toString('hex')}`;
      let leased = 0;
      for (let k = 0; k < Math.min(200, Math.max(1, jobs)); k++) {
        if (!(await claimJob(pool, { workerId, leaseSeconds: 10 }))) break;
        leased++;
      }
      note('worker failure', `${workerId} leased ${leased} jobs and "crashed"; lease recovery reclaims them after ~10 s`);
      return { workerId, leased };
    },
    stopAll() {
      this.setNormal(false);
      this.stopStorm();
    },
  };
}
export type Simulator = ReturnType<typeof createSimulator>;
