import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { AuthorizedTechnicalAlert, ReadyTechnicalAlert, TechnicalAlertRepository }
  from '../../modules/notifications/application/dispatch-technical-alerts.js';
import type { TechnicalAlertDelivery } from '../../modules/notifications/domain/technical-alert.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import { poolTransaction } from './pool-transaction.js';

interface AuthorizedRow extends Record<string, unknown> {
  category: string; code: string; requiresReview: boolean; expiresAt: string;
}

/**
 * Durable R-06 alert worker adapter. Candidate scan is a plain bounded read;
 * every state transition is a short tenant transaction under the common lock
 * order. The sender holds a session advisory lock across the callback, with
 * no open transaction. Its release lets another worker classify the outcome.
 */
export class PgTechnicalAlertRepository implements TechnicalAlertRepository {
  private recoveryCursor: string | null = null;

  constructor(private readonly pool: Pool) {}

  async listReady(limit: number): Promise<readonly ReadyTechnicalAlert[]> {
    const { rows } = await this.pool.query<ReadyTechnicalAlert>(`SELECT tenant_id AS "tenantId",
      alert_id AS "alertId" FROM public.technical_alerts
      WHERE state='READY' AND expires_at>clock_timestamp()
      ORDER BY row_number() OVER (PARTITION BY tenant_id ORDER BY first_seen_at,alert_id),
        first_seen_at,tenant_id,alert_id LIMIT $1`, [limit]);
    return rows;
  }

  async attempt({ tenantId, alertId }: ReadyTechnicalAlert,
    deliver: (alert: AuthorizedTechnicalAlert) => Promise<TechnicalAlertDelivery | null>,
  ): Promise<TechnicalAlertDelivery | null> {
    const client = await this.pool.connect();
    let disconnected = false;
    // Checked-out pg clients can emit connection errors between queries.
    const onError = () => { disconnected = true; };
    client.on('error', onError);
    try {
      const db = drizzle(client, { logger: false });
      const lock = await db.execute<{ acquired: boolean }>(
        sql`SELECT pg_try_advisory_lock(${alertLockKey(alertId)}) AS acquired`);
      if (!lock.rows[0]?.acquired) return null;

      const ownerToken = randomUUID();
      const row = await db.transaction(async (tx) => {
        await lockTenantRows(tx, tenantId);
        const { cutoff } = await databaseTime(tx);
        const updated = await tx.execute<AuthorizedRow>(sql`UPDATE public.technical_alerts
          SET state='AUTHORIZED',owner_token=${ownerToken}
          WHERE tenant_id=${tenantId} AND alert_id=${alertId} AND state='READY'
            AND expires_at>${cutoff}::timestamptz
          RETURNING category,code,requires_review AS "requiresReview",expires_at::text AS "expiresAt"`);
        return updated.rows[0];
      });
      if (row === undefined) return null;
      if (disconnected) throw new Error('ALERT_DISPATCH_FAILED');

      const delivery = await deliver({ expiresAt: new Date(row.expiresAt).getTime(),
        payload: { tenantId, category: row.category, code: row.code, requiresReview: row.requiresReview } });
      if (delivery === null) return null;
      await db.transaction(async (tx) => {
        await lockTenantRows(tx, tenantId);
        const { cutoff } = await databaseTime(tx);
        await tx.execute(sql`UPDATE public.technical_alerts SET state=${delivery}
          WHERE tenant_id=${tenantId} AND alert_id=${alertId} AND state='AUTHORIZED'
            AND owner_token=${ownerToken} AND expires_at>${cutoff}::timestamptz`);
      });
      return delivery;
    } finally {
      // Discard the connection even on an uncertain COMMIT; the session lock
      // must never leak to a future checkout.
      client.release(true);
      client.off('error', onError);
    }
  }

  async recoverAbandoned(limit = 50): Promise<void> {
    const { rows } = await this.pool.query<ReadyTechnicalAlert>(`SELECT tenant_id AS "tenantId",
      alert_id AS "alertId" FROM public.technical_alerts
      WHERE state='AUTHORIZED' AND expires_at>clock_timestamp()
        AND ($1::uuid IS NULL OR alert_id>$1::uuid) ORDER BY alert_id LIMIT $2`, [this.recoveryCursor, limit]);
    for (const { tenantId, alertId } of rows) {
      await poolTransaction(this.pool, async (tx) => {
        const lock = await tx.execute<{ acquired: boolean }>(
          sql`SELECT pg_try_advisory_xact_lock(${alertLockKey(alertId)}) AS acquired`);
        if (!lock.rows[0]?.acquired) return;
        await lockTenantRows(tx, tenantId);
        const { cutoff } = await databaseTime(tx);
        // Keep the original token and expiry. Loss of the session is not
        // evidence that Telegram did not accept the request.
        await tx.execute(sql`UPDATE public.technical_alerts SET state='UNKNOWN'
          WHERE tenant_id=${tenantId} AND alert_id=${alertId} AND state='AUTHORIZED'
            AND expires_at>${cutoff}::timestamptz`);
      });
    }
    this.recoveryCursor = rows.length === limit ? rows.at(-1)!.alertId : null;
  }
}

// Two-int advisory keys are separate from the bigint tenant locks.
function alertLockKey(alertId: string) {
  return sql`hashtext('gloso:telegram:alert:v1'),hashtext(${alertId}::uuid::text)`;
}
