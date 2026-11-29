import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client, QueryResult } from 'pg';
import { DatabaseError } from './database-error.js';

// Lock only identifiers, never contact/config/ciphertext contents. The order
// must remain identical to R-06 and future application repositories.
const lockOrder = [
  ['tenants', 'id', 'id'], ['tenant_config', 'tenant_id', 'tenant_id'], ['services', 'tenant_id', 'id'],
  ['pilot_usage', 'tenant_id', 'tenant_id'], ['call_gates', 'tenant_id', 'tenant_id'], ['call_sessions', 'tenant_id', 'call_id'],
  ['booking_gates', 'tenant_id', 'tenant_id'], ['operations', 'tenant_id', 'operation_id'],
  ['booking_recovery_checks', 'tenant_id', 'tenant_id'], ['audit_logs', 'tenant_id', 'audit_id'],
  ['admin_actions', 'tenant_id', 'action_id'], ['technical_alerts', 'tenant_id', 'alert_id'],
  ['tenant_create_keys', 'tenant_id', 'key_digest'],
] as const;

/** One tenant/short transaction. No provider calls, decrypt, audit outcome
 * recalculation, duration estimate, new alert or recovery reset is permitted.
 */
export async function cleanupTenant(client: Client, tenantId: string): Promise<void> {
  try {
    await drizzle(client, { logger: false }).transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL search_path = pg_catalog, public`);
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text))`);
      for (const [table, tenantColumn, idColumn] of lockOrder) {
        await tx.execute(sql`SELECT ${sql.identifier(idColumn)} FROM public.${sql.identifier(table)}
          WHERE ${sql.identifier(tenantColumn)}=${tenantId}::uuid ORDER BY ${sql.identifier(idColumn)} FOR UPDATE`);
      }
      // Preserve PG microseconds: Date conversion would round a boundary. This
      // time is obtained only after all waits, never transaction-start now().
      const time = await tx.execute<{ cutoff: string }>(sql`SELECT clock_timestamp()::text AS cutoff`);
      const cutoff = time.rows[0]!.cutoff;
      const facts = await tx.execute<{ call_recovery: boolean; booking_recovery: boolean; usage_recovery: boolean }>(sql`SELECT
        (EXISTS(SELECT 1 FROM public.call_sessions WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz
          AND ai_state IN ('ADMITTED','ACTIVE','END_UNCONFIRMED'))
         OR EXISTS(SELECT 1 FROM public.call_gates g JOIN public.call_sessions c ON c.call_id=g.call_id AND c.tenant_id=g.tenant_id
          WHERE g.tenant_id=${tenantId} AND c.expires_at<=${cutoff}::timestamptz)) AS call_recovery,
        (EXISTS(SELECT 1 FROM public.operations WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz
          AND kind='BOOKING' AND status IN ('PENDING','UNCERTAIN'))
         OR EXISTS(SELECT 1 FROM public.booking_gates WHERE tenant_id=${tenantId} AND operation_expires_at<=${cutoff}::timestamptz)) AS booking_recovery,
        EXISTS(SELECT 1 FROM public.call_sessions WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz AND usage_state='PENDING') AS usage_recovery`);
      const fact = facts.rows[0]!;
      if (fact.usage_recovery) {
        const result = await tx.execute(sql`UPDATE public.pilot_usage SET usage_recovery_required=true WHERE tenant_id=${tenantId}`);
        if (result.rowCount !== 1) throw new Error();
      }
      if (fact.call_recovery) {
        const result = await tx.execute(sql`UPDATE public.call_gates SET state='RECOVERY_REQUIRED',call_id=NULL,
          lease_until=NULL,owner_version=owner_version+1 WHERE tenant_id=${tenantId}
          AND (call_id IS NULL OR call_id IN (SELECT call_id FROM public.call_sessions WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz))`);
        if (result.rowCount !== 1) throw new Error();
      }
      if (fact.booking_recovery) {
        // Refuse to overwrite a different live gate if the DB has violated the
        // application protocol; losing its identity would not be safe cleanup.
        const gate = await tx.execute(sql`SELECT tenant_id FROM public.booking_gates WHERE tenant_id=${tenantId}
          AND (operation_id IS NULL OR operation_expires_at<=${cutoff}::timestamptz)`);
        if (gate.rowCount !== 1) throw new Error();
        await tx.execute(sql`UPDATE public.booking_gates SET state='RECOVERY_REQUIRED',call_id=NULL,operation_id=NULL,
          operation_kind=NULL,operation_expires_at=NULL,owner_token=NULL,lease_until=NULL,owner_version=owner_version+1
          WHERE tenant_id=${tenantId} AND (state<>'RECOVERY_REQUIRED' OR operation_id IS NOT NULL)`);
      }
      await tx.execute(sql`DELETE FROM public.booking_recovery_checks WHERE tenant_id=${tenantId}
        AND (valid_until<=${cutoff}::timestamptz OR operation_expires_at<=${cutoff}::timestamptz)`);
      await tx.execute(sql`UPDATE public.call_sessions SET handling_state='OPEN',primary_operation_id=NULL,primary_operation_kind=NULL
        WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz AND primary_operation_id IS NOT NULL`);
      await tx.execute(sql`DELETE FROM public.operations WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz AND kind='BOOKING_SMS'`);
      await tx.execute(sql`DELETE FROM public.operations WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz`);
      await tx.execute(sql`DELETE FROM public.call_sessions WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz`);
      await tx.execute(sql`UPDATE public.call_sessions SET audit_id=NULL,audit_state='DETACHED' WHERE tenant_id=${tenantId}
        AND audit_id IN (SELECT audit_id FROM public.audit_logs WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz)`);
      await tx.execute(sql`DELETE FROM public.audit_logs WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz`);
      await tx.execute(sql`DELETE FROM public.admin_actions WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz`);
      await tx.execute(sql`DELETE FROM public.technical_alerts WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz`);
      await tx.execute(sql`DELETE FROM public.tenant_create_keys WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz`);

      const erasure = await tx.execute(sql`SELECT tenant_id FROM public.tenant_config WHERE tenant_id=${tenantId}
        AND lifecycle='OFFBOARDING' AND erase_after<=${cutoff}::timestamptz`);
      if (erasure.rowCount === 1) {
        // By contract no new calls are admitted in OFFBOARDING. At 14 days all
        // original 7-day windows must have elapsed. An inconsistent live row
        // blocks the transaction instead of deleting it as if it had expired.
        const live = await tx.execute(sql`SELECT call_id FROM public.call_sessions WHERE tenant_id=${tenantId} LIMIT 1`);
        if (live.rowCount !== 0) throw new Error();
        await tx.execute(sql`DELETE FROM public.admin_actions WHERE tenant_id=${tenantId}`);
        await tx.execute(sql`DELETE FROM public.technical_alerts WHERE tenant_id=${tenantId}`);
        await tx.execute(sql`UPDATE public.tenant_create_keys SET state='RETIRED',tenant_id=NULL WHERE tenant_id=${tenantId}`);
        await tx.execute(sql`DELETE FROM public.services WHERE tenant_id=${tenantId}`);
        await tx.execute(sql`DELETE FROM public.tenant_config WHERE tenant_id=${tenantId}`);
        await tx.execute(sql`DELETE FROM public.pilot_usage WHERE tenant_id=${tenantId}`);
        await tx.execute(sql`DELETE FROM public.call_gates WHERE tenant_id=${tenantId}`);
        await tx.execute(sql`DELETE FROM public.booking_gates WHERE tenant_id=${tenantId}`);
      }
      await tx.execute(sql`DELETE FROM public.tenants t WHERE id=${tenantId}
        AND NOT EXISTS(SELECT 1 FROM public.tenant_config WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.audit_logs WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.pilot_usage WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.call_gates WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.call_sessions WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.booking_gates WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.booking_recovery_checks WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.admin_actions WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.technical_alerts WHERE tenant_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM public.tenant_create_keys WHERE tenant_id=t.id)`);
    });
  } catch {
    throw new DatabaseError('RETENTION_FAILED');
  }
}

/** Full startup sweep in bounded candidate batches. Each tenant commits
 * separately. Caller owns a dedicated Client and must serialize calls on it.
 */
export async function cleanupExpiredData(client: Client): Promise<void> {
  try {
    let after: string | null = null;
    for (;;) {
      const result: QueryResult<{ tenant_id: string }> = await client.query(`WITH candidates AS (
        SELECT tenant_id FROM public.call_sessions WHERE expires_at<=clock_timestamp()
        UNION SELECT tenant_id FROM public.operations WHERE expires_at<=clock_timestamp()
        UNION SELECT tenant_id FROM public.booking_recovery_checks WHERE valid_until<=clock_timestamp()
        UNION SELECT tenant_id FROM public.audit_logs WHERE expires_at<=clock_timestamp()
        UNION SELECT tenant_id FROM public.admin_actions WHERE expires_at<=clock_timestamp()
        UNION SELECT tenant_id FROM public.technical_alerts WHERE expires_at<=clock_timestamp()
        UNION SELECT tenant_id FROM public.tenant_create_keys WHERE tenant_id IS NOT NULL AND expires_at<=clock_timestamp()
        UNION SELECT tenant_id FROM public.tenant_config WHERE lifecycle='OFFBOARDING' AND erase_after<=clock_timestamp()
        UNION SELECT id FROM public.tenants t WHERE
          NOT EXISTS(SELECT 1 FROM public.tenant_config WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.audit_logs WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.pilot_usage WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.call_gates WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.call_sessions WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.booking_gates WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.booking_recovery_checks WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.admin_actions WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.technical_alerts WHERE tenant_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM public.tenant_create_keys WHERE tenant_id=t.id)
        ) SELECT tenant_id FROM candidates WHERE ($1::uuid IS NULL OR tenant_id>$1::uuid) ORDER BY tenant_id LIMIT 100`, [after]);
      if (result.rows.length === 0) {
        // A final rescan handles rows that expired behind the keyset cursor.
        if (after !== null) { after = null; continue; }
        break;
      }
      for (const row of result.rows) await cleanupTenant(client, row.tenant_id);
      after = result.rows.at(-1)!.tenant_id;
    }
    // RETIRED keys have no tenant lock/anchor. Lock/update nothing else here.
    for (;;) {
      const result = await client.query(`DELETE FROM public.tenant_create_keys WHERE key_digest IN (
        SELECT key_digest FROM public.tenant_create_keys WHERE tenant_id IS NULL AND expires_at<=clock_timestamp()
        ORDER BY key_digest LIMIT 100) RETURNING 1`);
      if (result.rowCount === 0) break;
    }
  } catch {
    throw new DatabaseError('RETENTION_FAILED');
  }
}
