import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { poolTransaction } from './pool-transaction.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';

/** Call only under the tenant lock. Commit the flags and signals together. */
export async function recordPilotAlerts(tx: TenantTransaction, tenantId: string, cutoff: string,
  source: 'ADMISSION' | 'SCAN'): Promise<void> {
  const pending = await tx.execute<{ expiry: boolean; minutes: boolean }>(sql`
    SELECT ends_at<=${cutoff}::timestamptz AND NOT expiry_alert_recorded AS expiry,
      ${source === 'SCAN'} AND used_minutes>=minutes_limit AND NOT minutes_alert_recorded AS minutes
    FROM public.pilot_usage WHERE tenant_id=${tenantId} AND activated_at IS NOT NULL`);
  const row = pending.rows[0];
  if (!row || (!row.expiry && !row.minutes)) return;

  await tx.execute(sql`UPDATE public.pilot_usage SET
    expiry_alert_recorded=expiry_alert_recorded OR ${row.expiry},
    minutes_alert_recorded=minutes_alert_recorded OR ${row.minutes}
    WHERE tenant_id=${tenantId}`);
  for (const [needed, category, code] of [
    [row.expiry, 'PILOT_EXPIRED', 'PILOT_ENDED'],
    [row.minutes, 'PILOT_MINUTES_EXHAUSTED', 'MINUTES_EXHAUSTED'],
  ] as const) {
    if (!needed) continue;
    await tx.execute(sql`INSERT INTO public.technical_alerts
      (alert_id,tenant_id,category,code,requires_review,first_seen_at,expires_at)
      VALUES (${randomUUID()},${tenantId},${category},${code},false,${cutoff}::timestamptz,
        ${cutoff}::timestamptz+interval '168 hours')`);
  }
}

export async function scanPilotAlerts(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ tenantId: string }>(`SELECT p.tenant_id AS "tenantId"
    FROM public.pilot_usage p JOIN public.tenant_config c USING (tenant_id)
    WHERE p.activated_at IS NOT NULL AND c.lifecycle='CONFIGURED'
      AND ((p.ends_at<=clock_timestamp() AND NOT p.expiry_alert_recorded)
        OR (p.used_minutes>=p.minutes_limit AND NOT p.minutes_alert_recorded))
    ORDER BY p.tenant_id LIMIT 100`);
  for (const { tenantId } of rows) {
    await poolTransaction(pool, async (tx) => {
      await lockTenantRows(tx, tenantId);
      const { cutoff } = await databaseTime(tx);
      const live = await tx.execute(sql`SELECT 1 FROM public.tenant_config
        WHERE tenant_id=${tenantId} AND lifecycle='CONFIGURED'`);
      if (live.rowCount === 1) await recordPilotAlerts(tx, tenantId, cutoff, 'SCAN');
    });
  }
}
