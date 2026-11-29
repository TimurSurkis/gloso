import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { configurationComplete, TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import type { TenantSettings } from '../../modules/tenants/domain/tenant.js';
import type { AdmissionUpdate, PilotActivation, PilotAdministrationRepository, PilotCalendar } from '../../modules/access/application/manage-pilot.js';
import { poolTransaction } from './pool-transaction.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';

type Config = Pick<TenantSettings, 'mode' | 'voicePhone' | 'voiceProfileRef' | 'agentRef' | 'agentProfileRef'
  | 'calendarRef' | 'calendarProfileRef' | 'employeePhone' | 'smsProfileRef'>
  & { version: string; lifecycle: string; paused: boolean } & Record<string, unknown>;

export class PgPilotAdministrationRepository implements PilotAdministrationRepository {
  #available = true;
  constructor(private readonly pool: Pool, private readonly calendar: PilotCalendar) {
    pool.on('error', () => { this.#available = false; });
  }

  async activate(tenantId: string, expectedVersion: string): Promise<PilotActivation> {
    return this.run(async (tx) => {
      const config = await this.configured(tx, tenantId);
      const { cutoff, now } = await databaseTime(tx);
      const usage = (await tx.execute<{ activatedAt: string | null; endsAt: string | null; minutesLimit: number;
        usedMinutes: string; usageUnresolved: boolean }>(sql`SELECT activated_at AS "activatedAt",ends_at AS "endsAt",
        minutes_limit AS "minutesLimit",used_minutes::text AS "usedMinutes",(usage_recovery_required OR EXISTS(
          SELECT 1 FROM public.call_sessions WHERE tenant_id=${tenantId} AND ai_state='ENDED' AND usage_state='PENDING'
          AND expires_at>${cutoff}::timestamptz)) AS "usageUnresolved" FROM public.pilot_usage WHERE tenant_id=${tenantId}`)).rows[0];
      if (usage === undefined) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
      if (usage.activatedAt !== null && usage.endsAt !== null) {
        const activatedAt = new Date(usage.activatedAt); const endsAt = new Date(usage.endsAt);
        if (!Number.isFinite(activatedAt.getTime()) || !Number.isFinite(endsAt.getTime()) || endsAt <= activatedAt) {
          throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
        }
        return { status: 'ALREADY_ACTIVATED', tenantId, configVersion: config.version, pilot: { ...usage, activatedAt, endsAt } };
      }
      this.expected(config, expectedVersion);
      if (!configurationComplete(config)) throw new TenantAdminError('CONFIGURATION_INCOMPLETE');
      const endsAt = this.calendar.endAfter14Days(new Date(now));
      if (!Number.isFinite(endsAt.getTime()) || endsAt <= now) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
      const updated = await tx.execute(sql`UPDATE public.pilot_usage SET activated_at=${now},ends_at=${endsAt}
        WHERE tenant_id=${tenantId} AND activated_at IS NULL AND ends_at IS NULL`);
      if (updated.rowCount !== 1) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
      await this.action(tx, tenantId, 'PILOT_ACTIVATED', cutoff);
      return { status: 'ACTIVATED', tenantId, configVersion: config.version, pilot: { ...usage, activatedAt: now, endsAt } };
    });
  }

  async setPaused(tenantId: string, expectedVersion: string, paused: boolean): Promise<AdmissionUpdate> {
    return this.run(async (tx) => {
      const config = await this.configured(tx, tenantId); this.expected(config, expectedVersion);
      if (config.paused === paused) return { tenantId, configVersion: config.version, paused };
      const { cutoff } = await databaseTime(tx);
      const updated = await tx.execute<{ version: string }>(sql`UPDATE public.tenant_config
        SET admission_paused=${paused},config_version=config_version+1,updated_at=${cutoff}::timestamptz
        WHERE tenant_id=${tenantId} AND lifecycle='CONFIGURED' AND config_version=${expectedVersion} RETURNING config_version::text AS version`);
      if (updated.rowCount !== 1) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
      await this.action(tx, tenantId, paused ? 'ADMISSION_PAUSED' : 'ADMISSION_RESUMED', cutoff);
      return { tenantId, configVersion: updated.rows[0]!.version, paused };
    });
  }

  private async configured(tx: TenantTransaction, tenantId: string): Promise<Config> {
    await lockTenantRows(tx, tenantId); const { cutoff } = await databaseTime(tx);
    const config = (await tx.execute<Config>(sql`SELECT config_version::text AS version,lifecycle,admission_paused AS paused,mode,
      voice_phone AS "voicePhone",voice_profile_ref AS "voiceProfileRef",agent_ref AS "agentRef",agent_profile_ref AS "agentProfileRef",
      calendar_ref AS "calendarRef",calendar_profile_ref AS "calendarProfileRef",employee_phone AS "employeePhone",sms_profile_ref AS "smsProfileRef"
      FROM public.tenant_config WHERE tenant_id=${tenantId} AND (lifecycle='CONFIGURED' OR erase_after>${cutoff}::timestamptz)`)).rows[0];
    if (config === undefined) throw new TenantAdminError('TENANT_NOT_FOUND');
    if (config.lifecycle !== 'CONFIGURED') throw new TenantAdminError('TENANT_NOT_SERVICEABLE');
    return config;
  }
  private expected(config: Config, version: string): void {
    if (config.version !== version) throw new TenantAdminError('CONFIG_VERSION_CONFLICT', config.version);
  }
  private async action(tx: TenantTransaction, tenantId: string, action: 'PILOT_ACTIVATED' | 'ADMISSION_PAUSED' | 'ADMISSION_RESUMED', cutoff: string): Promise<void> {
    await tx.execute(sql`INSERT INTO public.admin_actions (action_id,tenant_id,actor,action,occurred_at,expires_at)
      VALUES (${randomUUID()},${tenantId},'ADMIN',${action},${cutoff}::timestamptz,${cutoff}::timestamptz+interval '168 hours')`);
  }
  private async run<T>(body: (tx: TenantTransaction) => Promise<T>): Promise<T> {
    try {
      if (!this.#available) throw new Error();
      return await poolTransaction(this.pool, body);
    } catch (error: unknown) {
      if (error instanceof TenantAdminError) throw error;
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }
}
