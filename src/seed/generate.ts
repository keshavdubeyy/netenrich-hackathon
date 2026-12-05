// Pure, deterministic seed data generator: same code => byte-identical output.
// No Date.now(), no Math.random(): a seeded PRNG and content-derived UUIDs only.
import { createHash } from 'node:crypto';
import { SEVERITY_PRIORITY, computeFingerprint, type Severity } from '../services/alertModel';
import {
  ALERT_TYPES, DEMO_TENANTS, ENVIRONMENTS, INDUSTRY_SERVICES, NAME_PREFIXES, NAME_SUFFIXES,
  RECURRING_SIGNATURES, REGIONS, TEAMS,
} from './catalog';

export const SEED = 20261130;
export const TENANT_COUNT = 500;
export const ALERT_COUNT = 500;
/** Sample window: 6 hours of a weekday, UTC. */
export const WINDOW_START = Date.parse('2026-11-30T08:00:00.000Z');
export const WINDOW_MS = 6 * 60 * 60 * 1000;
const DEMO_RANDOM_ALERTS_PER_TENANT = 22;

export interface SeedTenant {
  id: string;
  slug: string;
  name: string;
  industry: string;
  plan: 'standard' | 'business' | 'enterprise';
  ingestRatePerMinute: number;
  services: string[];
  regions: string[];
}

export interface SeedAlert {
  id: string;
  tenantId: string;
  eventId: string;
  severity: Severity;
  priority: number;
  fingerprint: string;
  service: string;
  environment: string;
  region: string;
  alertType: string;
  title: string;
  payload: Record<string, unknown>;
  occurredAt: string;
  receivedAt: string;
}

/** mulberry32: tiny, fast, well-distributed 32-bit PRNG. */
function createRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const weighted = <T>(items: ReadonlyArray<readonly [T, number]>): T => {
    const total = items.reduce((s, [, w]) => s + w, 0);
    let r = next() * total;
    for (const [item, w] of items) {
      if ((r -= w) < 0) return item;
    }
    return items[items.length - 1]![0];
  };
  return { next, int, pick, weighted };
}
type Rng = ReturnType<typeof createRng>;

/** Content-derived UUID (RFC 9562 version 8 layout) so reruns produce identical ids. */
export function deterministicUuid(key: string): string {
  const b = createHash('sha256').update(`signalops:${key}`).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const INTEGER_UNITS = new Set(['nodes', 'replicas', 'messages', 'days', 'event', 'bool']);
const PLAN_RATE ={ standard: 3000, business: 6000, enterprise: 20000 } as const;

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function generateTenants(rng: Rng): SeedTenant[] {
  const tenants: SeedTenant[] = DEMO_TENANTS.map((d) => ({
    id: deterministicUuid(`tenant:${d.slug}`),
    slug: d.slug,
    name: d.name,
    industry: d.industry,
    plan: d.plan,
    ingestRatePerMinute: PLAN_RATE[d.plan],
    services: d.services,
    regions: d.regions,
  }));

  const combos: Array<[string, string]> = [];
  for (const prefix of NAME_PREFIXES) {
    for (const [suffix, industry] of NAME_SUFFIXES) combos.push([`${prefix} ${suffix}`, industry]);
  }
  // Fisher-Yates shuffle with the seeded RNG.
  for (let i = combos.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [combos[i], combos[j]] = [combos[j]!, combos[i]!];
  }

  for (const [name, industry] of combos.slice(0, TENANT_COUNT - tenants.length)) {
    const slug = slugify(name);
    const plan = rng.weighted([['standard', 70], ['business', 25], ['enterprise', 5]] as const);
    const primary = rng.pick(REGIONS);
    const regions = rng.next() < 0.4 ? [primary, rng.pick(REGIONS.filter((r) => r !== primary))] : [primary];
    tenants.push({
      id: deterministicUuid(`tenant:${slug}`),
      slug, name, industry, plan,
      ingestRatePerMinute: PLAN_RATE[plan],
      services: INDUSTRY_SERVICES[industry]!,
      regions,
    });
  }
  return tenants;
}

function pickSeverity(rng: Rng, alertType: string, environment: string): Severity {
  const [c, w, i] = ALERT_TYPES[alertType]!.severityWeights;
  let sev = rng.weighted([['critical', c], ['warning', w], ['info', i]] as const) as Severity;
  // Non-production problems rarely warrant paging someone.
  if (sev === 'critical' && environment !== 'production') sev = 'warning';
  return sev;
}

function buildAlert(
  rng: Rng, tenant: SeedTenant, seq: number,
  p: { service: string; environment: string; region: string; alertType: string; occurredMs: number },
): SeedAlert {
  const spec = ALERT_TYPES[p.alertType]!;
  const severity = pickSeverity(rng, p.alertType, p.environment);
  const [threshold, lo, hi] = spec.range;
  const raw = lo + rng.next() * (hi - lo);
  const value = INTEGER_UNITS.has(spec.unit) ? Math.round(raw) : Math.round(raw * 100) / 100;
  const eventId = `evt_${createHash('sha256').update(`${tenant.slug}:${seq}`).digest('hex').slice(0, 24)}`;
  const occurredAt = new Date(p.occurredMs).toISOString();
  // Monitoring agents typically deliver within a few seconds.
  const receivedAt = new Date(p.occurredMs + rng.int(300, 6000)).toISOString();
  const title = spec.title.replace('{service}', p.service);
  const instance = `${p.service}-${rng.int(0, 11)}`;

  return {
    id: deterministicUuid(`alert:${tenant.slug}:${eventId}`),
    tenantId: tenant.id,
    eventId,
    severity,
    priority: SEVERITY_PRIORITY[severity],
    fingerprint: computeFingerprint({ service: p.service, environment: p.environment, alertType: p.alertType }),
    service: p.service,
    environment: p.environment,
    region: p.region,
    alertType: p.alertType,
    title,
    occurredAt,
    receivedAt,
    // What the customer's monitoring tool sent, preserved verbatim.
    payload: {
      event_id: eventId,
      source: spec.source,
      severity,
      title,
      service: p.service,
      environment: p.environment,
      region: p.region,
      alert_type: p.alertType,
      occurred_at: occurredAt,
      metric: { name: spec.metric, value, threshold, unit: spec.unit },
      labels: { team: rng.pick(TEAMS), instance, cluster: `${p.environment}-${p.region}` },
      runbook_url: `https://runbooks.${tenant.slug}.example/${p.alertType}`,
    },
  };
}

export interface SeedDataset {
  tenants: SeedTenant[];
  alerts: SeedAlert[];
}

export function generateDataset(): SeedDataset {
  const rng = createRng(SEED);
  const tenants = generateTenants(rng);
  const bySlug = new Map(tenants.map((t) => [t.slug, t]));
  const seqByTenant = new Map<string, number>();
  const nextSeq = (slug: string) => {
    const n = (seqByTenant.get(slug) ?? 0) + 1;
    seqByTenant.set(slug, n);
    return n;
  };
  const alertTypes = Object.keys(ALERT_TYPES);
  const environments = ENVIRONMENTS as Array<[string, number]>;
  const randomTime = () => WINDOW_START + Math.floor(rng.next() * WINDOW_MS);

  const alerts: SeedAlert[] = [];

  // 1. Recurring failure signatures: same fingerprint firing repeatedly across the window.
  for (const sig of RECURRING_SIGNATURES) {
    const tenant = bySlug.get(sig.tenantSlug)!;
    const interval = WINDOW_MS / sig.occurrences;
    for (let i = 0; i < sig.occurrences; i++) {
      const occurredMs = WINDOW_START + Math.floor(i * interval + rng.next() * interval * 0.5);
      alerts.push(buildAlert(rng, tenant, nextSeq(tenant.slug), { ...sig, occurredMs }));
    }
  }

  // 2. Background noise for demo tenants.
  for (const demo of DEMO_TENANTS) {
    const tenant = bySlug.get(demo.slug)!;
    for (let i = 0; i < DEMO_RANDOM_ALERTS_PER_TENANT; i++) {
      alerts.push(buildAlert(rng, tenant, nextSeq(tenant.slug), {
        service: rng.pick(tenant.services),
        environment: rng.weighted(environments),
        region: rng.pick(tenant.regions),
        alertType: rng.pick(alertTypes),
        occurredMs: randomTime(),
      }));
    }
  }

  // 3. Remaining alerts spread over generated tenants with a skew (some tenants are noisier).
  const generated = tenants.slice(DEMO_TENANTS.length);
  while (alerts.length < ALERT_COUNT) {
    const tenant = generated[Math.floor(rng.next() ** 2 * generated.length)]!;
    alerts.push(buildAlert(rng, tenant, nextSeq(tenant.slug), {
      service: rng.pick(tenant.services),
      environment: rng.weighted(environments),
      region: rng.pick(tenant.regions),
      alertType: rng.pick(alertTypes),
      occurredMs: randomTime(),
    }));
  }

  alerts.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
  return { tenants, alerts };
}
