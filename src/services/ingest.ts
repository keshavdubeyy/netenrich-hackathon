// Alert ingestion: validate, then store the alert and its processing job in one transaction.
//
// The request body *is* the payload: it is stored verbatim, and the indexed columns
// (event_id, severity, ...) are read from it. event_id is therefore taken from
// payload.event_id, and alerts_payload_event_id_chk in the database rejects any row
// where the two differ, so they cannot drift apart even if this code changes.
import type { Pool } from 'pg';
import { withTransaction } from '../db/pool';
import { SEVERITIES, SEVERITY_PRIORITY, computeFingerprint, type Severity } from './alertModel';

export interface ValidAlert {
  eventId: string;
  severity: Severity;
  service: string;
  environment: string;
  region: string | null;
  alertType: string;
  title: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export type ValidationResult = { ok: true; alert: ValidAlert } | { ok: false; errors: string[] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(body: Record<string, unknown>, field: string, max: number, errors: string[]): string {
  const v = body[field];
  if (typeof v !== 'string' || v.length === 0 || v.length > max) {
    errors.push(`${field} must be a non-empty string of at most ${max} characters`);
    return '';
  }
  return v;
}

export function validateAlert(body: unknown): ValidationResult {
  if (!isPlainObject(body)) return { ok: false, errors: ['body must be a JSON object'] };
  const errors: string[] = [];

  const eventId = str(body, 'event_id', 200, errors);
  const severity = body.severity;
  if (typeof severity !== 'string' || !(SEVERITIES as readonly string[]).includes(severity)) {
    errors.push(`severity must be one of: ${SEVERITIES.join(', ')}`);
  }
  const service = str(body, 'service', 200, errors);
  const environment = str(body, 'environment', 100, errors);
  const alertType = str(body, 'alert_type', 200, errors);
  const title = str(body, 'title', 500, errors);

  let region: string | null = null;
  if (body.region !== undefined && body.region !== null) {
    region = str(body, 'region', 100, errors) || null;
  }

  let occurredAt = '';
  if (typeof body.occurred_at !== 'string' || !Number.isFinite(Date.parse(body.occurred_at))) {
    errors.push('occurred_at must be an ISO 8601 timestamp');
  } else {
    occurredAt = new Date(body.occurred_at).toISOString();
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    alert: {
      eventId, severity: severity as Severity, service, environment, region, alertType, title, occurredAt,
      payload: body,
    },
  };
}

export type IngestResult = { status: 'accepted' | 'duplicate'; alertId: string };

/**
 * Stores the alert and its pending job atomically. A retry with the same (tenant, event_id)
 * returns the existing alert and creates nothing. The caller should only acknowledge the
 * sender after this resolves, i.e. after COMMIT.
 */
export async function ingestAlert(pool: Pool, tenantId: string, alert: ValidAlert): Promise<IngestResult> {
  if (alert.payload.event_id !== alert.eventId) {
    // Unreachable through validateAlert; kept so a future caller cannot bypass the rule.
    throw Object.assign(new Error('payload.event_id does not match event_id'), { status: 422 });
  }
  return withTransaction(pool, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO alerts (tenant_id, event_id, severity, fingerprint, service, environment,
                           region, alert_type, title, payload, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (tenant_id, event_id) DO NOTHING
       RETURNING id`,
      [
        tenantId, alert.eventId, alert.severity,
        computeFingerprint({ service: alert.service, environment: alert.environment, alertType: alert.alertType }),
        alert.service, alert.environment, alert.region, alert.alertType, alert.title,
        JSON.stringify(alert.payload), alert.occurredAt,
      ],
    );
    const row = inserted.rows[0];
    if (row) {
      await client.query(
        `INSERT INTO processing_jobs (tenant_id, alert_id, priority) VALUES ($1, $2, $3)`,
        [tenantId, row.id, SEVERITY_PRIORITY[alert.severity]],
      );
      return { status: 'accepted', alertId: row.id };
    }
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM alerts WHERE tenant_id = $1 AND event_id = $2`, [tenantId, alert.eventId]);
    return { status: 'duplicate', alertId: existing.rows[0]!.id };
  });
}

export const MAX_BATCH = 500;

export type BatchItemResult = { index: number; status: 'accepted' | 'duplicate'; alertId: string };

/**
 * Stores many alerts and their jobs in ONE transaction: either every new alert and its job
 * is committed, or nothing is. Alerts already stored, and repeats of an event_id within the
 * batch, are reported as duplicates (the first occurrence in the batch wins).
 */
export async function ingestBatch(pool: Pool, tenantId: string, alerts: ValidAlert[]): Promise<BatchItemResult[]> {
  if (alerts.some((a) => a.payload.event_id !== a.eventId)) {
    throw Object.assign(new Error('payload.event_id does not match event_id'), { status: 422 });
  }
  const firstIndex = new Map<string, number>();
  alerts.forEach((a, i) => { if (!firstIndex.has(a.eventId)) firstIndex.set(a.eventId, i); });
  // Insert in event_id order so concurrent overlapping batches lock keys in the same order (no deadlock).
  const unique = [...firstIndex.values()].map((i) => alerts[i]!)
    .sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));

  return withTransaction(pool, async (client) => {
    const inserted = await client.query<{ id: string; event_id: string; severity: Severity }>(
      `INSERT INTO alerts (tenant_id, event_id, severity, fingerprint, service, environment,
                           region, alert_type, title, payload, occurred_at)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
                                $7::text[], $8::text[], $9::text[], $10::jsonb[], $11::timestamptz[])
       ON CONFLICT (tenant_id, event_id) DO NOTHING
       RETURNING id, event_id, severity`,
      [
        tenantId, unique.map((a) => a.eventId), unique.map((a) => a.severity),
        unique.map((a) => computeFingerprint({ service: a.service, environment: a.environment, alertType: a.alertType })),
        unique.map((a) => a.service), unique.map((a) => a.environment), unique.map((a) => a.region),
        unique.map((a) => a.alertType), unique.map((a) => a.title),
        unique.map((a) => JSON.stringify(a.payload)), unique.map((a) => a.occurredAt),
      ],
    );
    if (inserted.rows.length > 0) {
      await client.query(
        `INSERT INTO processing_jobs (tenant_id, alert_id, priority)
         SELECT $1, * FROM unnest($2::uuid[], $3::smallint[])`,
        [tenantId, inserted.rows.map((r) => r.id), inserted.rows.map((r) => SEVERITY_PRIORITY[r.severity])],
      );
    }
    const accepted = new Map(inserted.rows.map((r) => [r.event_id, r.id]));
    const missing = unique.map((a) => a.eventId).filter((e) => !accepted.has(e));
    const existing = new Map<string, string>();
    if (missing.length > 0) {
      const { rows } = await client.query<{ id: string; event_id: string }>(
        `SELECT id, event_id FROM alerts WHERE tenant_id = $1 AND event_id = ANY($2::text[])`, [tenantId, missing]);
      for (const r of rows) existing.set(r.event_id, r.id);
    }
    return alerts.map((a, index) => {
      const newId = accepted.get(a.eventId);
      if (newId && firstIndex.get(a.eventId) === index) return { index, status: 'accepted' as const, alertId: newId };
      return { index, status: 'duplicate' as const, alertId: newId ?? existing.get(a.eventId)! };
    });
  });
}
