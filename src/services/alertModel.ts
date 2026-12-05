// Shared alert vocabulary used by seed data now and by ingestion in a later phase.
import { createHash } from 'node:crypto';

export const SEVERITIES = ['critical', 'warning', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Lower number = processed first. Mirrors the CHECK on processing_jobs.priority. */
export const SEVERITY_PRIORITY: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/**
 * Grouping fingerprint: alerts with the same service, environment and alert type
 * belong to the same incident. Region is deliberately excluded so a multi-region
 * outage becomes one incident rather than one per region.
 */
export function computeFingerprint(parts: { service: string; environment: string; alertType: string }): string {
  return createHash('sha256')
    .update([parts.service, parts.environment, parts.alertType].map((p) => p.toLowerCase()).join('|'))
    .digest('hex')
    .slice(0, 32);
}
