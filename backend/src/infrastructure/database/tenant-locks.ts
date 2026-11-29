import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

export type TenantTransaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];
// Metadata-only locks, including the expiry/detach path; ciphertext is fetched
// separately, only with a fresh live-expiry predicate after all lock waits.
const lockOrder = [
  ['tenants', 'id', 'id'], ['tenant_config', 'tenant_id', 'tenant_id'], ['services', 'tenant_id', 'id'],
  ['pilot_usage', 'tenant_id', 'tenant_id'], ['call_gates', 'tenant_id', 'tenant_id'], ['call_sessions', 'tenant_id', 'call_id'],
  ['booking_gates', 'tenant_id', 'tenant_id'], ['operations', 'tenant_id', 'operation_id'],
  ['booking_recovery_checks', 'tenant_id', 'tenant_id'], ['audit_logs', 'tenant_id', 'audit_id'],
  ['admin_actions', 'tenant_id', 'action_id'], ['technical_alerts', 'tenant_id', 'alert_id'],
  ['tenant_create_keys', 'tenant_id', 'key_digest'],
] as const;

export async function lockTenantRows(tx: TenantTransaction, tenantId: string): Promise<void> {
  await tx.execute(sql`SET LOCAL search_path = pg_catalog, public`);
  await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
  await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text))`);
  for (const [table, tenantColumn, idColumn] of lockOrder) {
    await tx.execute(sql`SELECT ${sql.identifier(idColumn)} FROM public.${sql.identifier(table)}
      WHERE ${sql.identifier(tenantColumn)}=${tenantId}::uuid ORDER BY ${sql.identifier(idColumn)} FOR UPDATE`);
  }
}

export async function databaseTime(tx: TenantTransaction): Promise<{ now: Date; cutoff: string }> {
  const result = await tx.execute<{ now: string; cutoff: string }>(sql`WITH instant AS MATERIALIZED
    (SELECT clock_timestamp() AS value) SELECT value AS now,value::text AS cutoff FROM instant`);
  // Drizzle's raw node-postgres executor intentionally returns timestamp text,
  // unlike plain pg and mapped ORM columns. Decode explicitly at this boundary.
  const row = result.rows[0]!;
  return { now: new Date(row.now), cutoff: row.cutoff };
}
