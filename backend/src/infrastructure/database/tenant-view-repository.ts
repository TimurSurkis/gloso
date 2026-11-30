import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import { tenantViewSchema } from '../../modules/tenants/application/tenant-view.js';
import type { TenantView, TenantViewRepository } from '../../modules/tenants/application/tenant-view.js';
import { poolTransaction } from './pool-transaction.js';
import { lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';

/** One locked, consistent snapshot; only explicit Admin projection. Never
 * serialize an ORM row, ledger, ciphertext or call/provider operation linkage.
 */
export class PgTenantViewRepository implements TenantViewRepository {
  #available = true;
  constructor(private readonly pool: Pool) { pool.on('error', () => { this.#available = false; }); }
  async read(tenantId: string): Promise<TenantView> {
    try {
      if (!this.#available) throw new Error();
      return await poolTransaction(this.pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        return readTenantView(tx, tenantId);
      });
    } catch (error: unknown) {
      if (error instanceof TenantAdminError) throw error;
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }
}

/** Caller owns the full tenant lock order; mutation response is validated in
 * its SAME transaction, so malformed output rolls back the change/history.
 */
export async function readTenantView(tx: TenantTransaction, tenantId: string): Promise<TenantView> {
  const row = (await tx.execute<{ view: unknown }>(sql`SELECT jsonb_build_object(
    'tenant_id',c.tenant_id,'config_version',c.config_version::text,'lifecycle',c.lifecycle,
    'config',jsonb_build_object('display_name',c.display_name,'mode',c.mode,'admission_paused',c.admission_paused,
      'timezone',c.timezone,'voice_phone',c.voice_phone,'voice_profile_ref',c.voice_profile_ref,'agent_ref',c.agent_ref,
      'agent_profile_ref',c.agent_profile_ref,'calendar_ref',c.calendar_ref,'calendar_profile_ref',c.calendar_profile_ref,
      'employee_phone',c.employee_phone,'sms_profile_ref',c.sms_profile_ref,'max_ai_seconds',c.max_ai_seconds,
      'allowed_contact_countries',c.allowed_contact_countries,'minimum_lead_minutes',c.minimum_lead_minutes,
      'horizon_days',c.horizon_days,'slot_step_minutes',c.slot_step_minutes,'buffer_minutes',c.buffer_minutes,
      'close_on_public_holidays',c.close_on_public_holidays,'schedule',c.schedule),
    'services',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'duration_minutes',s.duration_minutes,
      'enabled',s.enabled) ORDER BY s.id) FROM public.services s WHERE s.tenant_id=c.tenant_id),'[]'::jsonb),
    'created_at',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updated_at',to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'offboarded_at',to_char(c.offboarded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'erase_after',to_char(c.erase_after AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS view
    FROM public.tenant_config c WHERE c.tenant_id=${tenantId}
      AND (c.lifecycle='CONFIGURED' OR c.erase_after>clock_timestamp())`)).rows[0];
  if (row === undefined) throw new TenantAdminError('TENANT_NOT_FOUND');
  const view = tenantViewSchema.parse(row.view);
  // A read never extends erasure; recheck after projection validation.
  const live = await tx.execute(sql`SELECT 1 FROM public.tenant_config WHERE tenant_id=${tenantId}
    AND (lifecycle='CONFIGURED' OR erase_after>clock_timestamp())`);
  if (live.rowCount !== 1) throw new TenantAdminError('TENANT_NOT_FOUND');
  return view;
}
