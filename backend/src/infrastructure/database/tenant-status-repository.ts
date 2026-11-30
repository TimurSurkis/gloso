import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import { scheduleViewSchema } from '../../modules/tenants/application/tenant-view.js';
import { tenantStatusSnapshotSchema } from '../../modules/access/application/tenant-status.js';
import type { TenantStatusRepository, TenantStatusSnapshot } from '../../modules/access/application/tenant-status.js';
import { poolTransaction } from './pool-transaction.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';

const MISSING = new TenantAdminError('DEPENDENCY_UNAVAILABLE');

/** One locked, consistent snapshot; explicit allowlist projection only. No
 * provider refs in output, no lease/owner/call linkage serialized, no external
 * HTTP under locks. Erasure rechecked after projection validation with fresh
 * DB time; any malformed output => DEPENDENCY_UNAVAILABLE. */
export class PgTenantStatusRepository implements TenantStatusRepository {
  #available = true;
  constructor(private readonly pool: Pool) { pool.on('error', () => { this.#available = false; }); }

  async read(tenantId: string): Promise<TenantStatusSnapshot> {
    try {
      if (!this.#available) throw new Error();
      return await poolTransaction(this.pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        const snapshot = await readTenantStatusSnapshot(tx, tenantId);
        // A read never extends erasure; recheck after projection validation.
        const { cutoff } = await databaseTime(tx);
        const live = await tx.execute(sql`SELECT 1 FROM public.tenant_config WHERE tenant_id=${tenantId}
          AND (lifecycle='CONFIGURED' OR erase_after>${cutoff}::timestamptz)`);
        if (live.rowCount !== 1) throw new TenantAdminError('TENANT_NOT_FOUND');
        return snapshot;
      });
    } catch (error: unknown) {
      if (error instanceof TenantAdminError) throw error;
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }
}

/** Shared read model for status and admission. Caller already holds the common
 * tenant lock order; no provider/HTTP call happens here. */
export async function readTenantStatusSnapshot(tx: TenantTransaction, tenantId: string): Promise<TenantStatusSnapshot> {
  const { now, cutoff } = await databaseTime(tx);
  const row = (await tx.execute<Record<string, unknown>>(sql`SELECT
    c.tenant_id,c.config_version::text AS config_version,c.lifecycle,c.admission_paused,c.mode,
    c.voice_phone,c.voice_profile_ref,c.agent_ref,c.agent_profile_ref,c.calendar_ref,c.calendar_profile_ref,
    c.employee_phone,c.sms_profile_ref,c.schedule,c.horizon_days,c.close_on_public_holidays,c.max_ai_seconds,
    (SELECT count(*) FROM public.services s WHERE s.tenant_id=c.tenant_id AND s.enabled)::text AS enabled_service_count,
    to_char(p.activated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS activated_at,
    to_char(p.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ends_at,p.minutes_limit,p.used_minutes::text AS used_minutes,
    (p.usage_recovery_required OR EXISTS(SELECT 1 FROM public.call_sessions cs WHERE cs.tenant_id=c.tenant_id
      AND cs.ai_state='ENDED' AND cs.usage_state='PENDING' AND cs.expires_at>${cutoff}::timestamptz)) AS usage_unresolved,
    g.state AS call_gate_state,g.owner_version::text AS call_gate_owner_version,
    b.state AS booking_gate_state,b.owner_version::text AS booking_gate_owner_version,b.operation_id AS booking_operation_id
    FROM public.tenant_config c
    JOIN public.pilot_usage p ON p.tenant_id=c.tenant_id
    JOIN public.call_gates g ON g.tenant_id=c.tenant_id
    JOIN public.booking_gates b ON b.tenant_id=c.tenant_id
    WHERE c.tenant_id=${tenantId} AND (c.lifecycle='CONFIGURED' OR c.erase_after>${cutoff}::timestamptz)`)).rows[0];
  if (row === undefined) {
    // Distinguish unknown tenant from corrupt/missing mandatory state.
    const tenant = await tx.execute(sql`SELECT 1 FROM public.tenant_config WHERE tenant_id=${tenantId}
      AND (lifecycle='CONFIGURED' OR erase_after>${cutoff}::timestamptz)`);
    if (tenant.rowCount !== 1) throw new TenantAdminError('TENANT_NOT_FOUND');
    throw MISSING;
  }
  const schedule = scheduleViewSchema.parse(row['schedule']);
  const settings = { mode: row['mode'], voicePhone: nullable(row['voice_phone']), voiceProfileRef: nullable(row['voice_profile_ref']),
    agentRef: nullable(row['agent_ref']), agentProfileRef: nullable(row['agent_profile_ref']), calendarRef: nullable(row['calendar_ref']),
    calendarProfileRef: nullable(row['calendar_profile_ref']), employeePhone: nullable(row['employee_phone']), smsProfileRef: nullable(row['sms_profile_ref']) };
    const snapshot = { tenantId: row['tenant_id'], lifecycle: row['lifecycle'], configVersion: row['config_version'],
    admissionPaused: row['admission_paused'], settings, schedule, horizonDays: Number(row['horizon_days']),
    closeOnPublicHolidays: row['close_on_public_holidays'], enabledServiceCount: Number(row['enabled_service_count']),
    maxAiSeconds: Number(row['max_ai_seconds']),
    pilot: { activatedAt: nullable(row['activated_at']), endsAt: nullable(row['ends_at']), minutesLimit: Number(row['minutes_limit']),
      usedMinutes: row['used_minutes'], usageUnresolved: row['usage_unresolved'] },
    callGate: { state: row['call_gate_state'], ownerVersion: row['call_gate_owner_version'] },
    bookingGate: { state: row['booking_gate_state'], ownerVersion: row['booking_gate_owner_version'], operationId: nullable(row['booking_operation_id']) },
    now };
  return tenantStatusSnapshotSchema.parse(snapshot);
}

function nullable(value: unknown): string | null { return value === null ? null : String(value); }
