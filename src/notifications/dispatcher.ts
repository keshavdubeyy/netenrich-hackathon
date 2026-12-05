// Delivers notification_outbox rows to a webhook, most urgent first.
//
// Rows are locked with FOR NO KEY UPDATE SKIP LOCKED for the duration of the HTTP call, so concurrent
// dispatchers never send the same row at the same time. If the process dies mid-call the
// transaction rolls back and the row is sent again later: delivery is at-least-once, and the
// receiver deduplicates by outbox id. (NO KEY UPDATE, not UPDATE: the receiver's foreign key
// from notification_receipts takes KEY SHARE on the same row, which FOR UPDATE would block.)
import type { Pool } from 'pg';
import { withTransaction } from '../db/pool';

export interface DispatchOptions {
  webhookUrl: string;
  batchSize?: number;
  timeoutMs?: number;
  maxAttempts?: number;
}

export interface DispatchResult {
  sent: number;
  failed: number;
}

export async function dispatchBatch(pool: Pool, opts: DispatchOptions): Promise<DispatchResult> {
  const maxAttempts = opts.maxAttempts ?? 8;
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string; tenant_id: string; payload: Record<string, unknown> }>(
      `SELECT id, tenant_id, payload FROM notification_outbox
       WHERE state = 'pending' AND next_attempt_at <= now()
       ORDER BY priority, next_attempt_at
       LIMIT $1
       FOR NO KEY UPDATE SKIP LOCKED`,
      [opts.batchSize ?? 20],
    );
    // HTTP calls run in parallel; database updates are applied one at a time on this client.
    const outcomes = await Promise.all(rows.map(async (row) => {
      try {
        const res = await fetch(opts.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ outbox_id: Number(row.id), tenant_id: row.tenant_id, ...row.payload }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000),
        });
        return { id: row.id, error: res.ok ? null : `HTTP ${res.status}` };
      } catch (err) {
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        return { id: row.id, error: [(err as Error).message, cause?.code ?? cause?.message].filter(Boolean).join(': ') };
      }
    }));
    let sent = 0;
    let failed = 0;
    for (const { id, error } of outcomes) {
      if (error === null) {
        sent++;
        await client.query(
          `UPDATE notification_outbox SET state = 'sent', sent_at = clock_timestamp(), attempts = attempts + 1,
                  last_error = NULL WHERE id = $1`, [id]);
      } else {
        failed++;
        // Failed notifications are kept: 'dead' after maxAttempts, for inspection.
        await client.query(
          `UPDATE notification_outbox
           SET attempts = attempts + 1, last_error = left($2, 2000),
               state = CASE WHEN attempts + 1 >= $3 THEN 'dead' ELSE 'pending' END,
               next_attempt_at = now() + make_interval(secs => least(60, power(2, attempts + 1)))
           WHERE id = $1`, [id, error, maxAttempts]);
      }
    }
    return { sent, failed };
  });
}
