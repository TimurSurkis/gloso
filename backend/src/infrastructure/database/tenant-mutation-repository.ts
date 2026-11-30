import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { changedAssignments, resourceChanged, TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import type { ResourceCandidate, TenantChanges, TenantSettings } from '../../modules/tenants/domain/tenant.js';
import type { TenantMutationRepository } from '../../modules/tenants/application/mutate-tenant.js';
import type { ScheduleReplacement, ServiceWrite } from '../../modules/tenants/application/configuration-input.js';
import { TenantInputError } from '../../modules/tenants/application/input-error.js';
import type { TenantView } from '../../modules/tenants/application/tenant-view.js';
import { poolTransaction } from './pool-transaction.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';
import { readTenantView } from './tenant-view-repository.js';
import { services, tenantConfig } from './schema.js';

interface ConfigRow extends TenantSettings, Record<string, unknown> { version: string; lifecycle: string;
  schedule: unknown; minimumLeadMinutes: number; horizonDays: number; slotStepMinutes: number; bufferMinutes: number; closeOnPublicHolidays: boolean }
const settings = (row: ConfigRow): TenantSettings => ({ displayName: row.displayName, mode: row.mode, voicePhone: row.voicePhone, voiceProfileRef: row.voiceProfileRef,
  agentRef: row.agentRef, agentProfileRef: row.agentProfileRef, calendarRef: row.calendarRef, calendarProfileRef: row.calendarProfileRef,
  employeePhone: row.employeePhone, smsProfileRef: row.smsProfileRef, maxAiSeconds: row.maxAiSeconds,
  allowedContactCountries: row.allowedContactCountries === null ? null : [...row.allowedContactCountries] });
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
function resourceUnique(error: unknown): boolean {
  for (let depth = 0; depth < 3 && typeof error === 'object' && error !== null; depth += 1) {
    const row = error as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (row.code === '23505' && typeof row.constraint === 'string'
      && ['tenant_voice_binding', 'tenant_agent_binding', 'tenant_calendar_binding'].includes(row.constraint)) return true;
    error = row.cause;
  }
  return false;
}

export class PgTenantMutationRepository implements TenantMutationRepository {
  #available = true;
  constructor(private readonly pool: Pool) { pool.on('error', () => { this.#available = false; }); }

  preflight(tenantId: string, version: string): Promise<TenantSettings> {
    return this.run(async (tx) => settings(await this.configured(tx, tenantId, version)));
  }
  patch(tenantId: string, version: string, changes: TenantChanges, verified: readonly ResourceCandidate[]): Promise<TenantView> {
    return this.run(async (tx) => {
      const row = await this.configured(tx, tenantId, version); const previous = settings(row); const next = { ...previous, ...changes };
      await this.resourceGuards(tx, tenantId, previous, next);
      for (const candidate of changedAssignments(previous, next)) {
        if (!verified.some((value) => value.kind === candidate.kind && value.id === candidate.id && value.profile === candidate.profile)) {
          throw new TenantAdminError('RESOURCE_NOT_VERIFIED');
        }
      }
      const changed = Object.keys(changes).some((key) => !equal(previous[key as keyof TenantSettings], next[key as keyof TenantSettings]));
      if (changed) {
        const { allowedContactCountries, ...rest } = changes;
        const update: Partial<typeof tenantConfig.$inferInsert> = { ...rest,
          ...(allowedContactCountries === undefined ? {} : { allowedContactCountries: allowedContactCountries === null ? null : [...allowedContactCountries] }) };
        const { cutoff } = await databaseTime(tx);
        await this.update(tx, tenantId, version, update, cutoff);
        await this.action(tx, tenantId, 'CONFIG_CHANGED', cutoff);
      }
      return readTenantView(tx, tenantId);
    });
  }

  replaceServices(tenantId: string, version: string, input: readonly ServiceWrite[]): Promise<TenantView> {
    return this.run(async (tx) => {
      await this.configured(tx, tenantId, version);
      const existing = await tx.select({ id: services.id, name: services.name, duration_minutes: services.durationMinutes, enabled: services.enabled })
        .from(services).where(eq(services.tenantId, tenantId)).orderBy(services.id);
      const own = new Map(existing.map((value) => [value.id, value]));
      for (const service of input) if (service.id !== null && !own.has(service.id)) throw new TenantAdminError('SERVICE_NOT_FOUND');
      if (existing.length + input.filter((value) => value.id === null).length > 200) {
        throw new TenantInputError([{ field: 'services', code: 'OUT_OF_RANGE' }]);
      }
      const wanted = new Map(input.filter((value) => value.id !== null).map((value) => [value.id!, value]));
      const next = existing.map((value) => wanted.get(value.id) ?? { ...value, enabled: false });
      next.push(...input.filter((value) => value.id === null).map((value) => ({ ...value, id: randomUUID() })));
      next.sort((a, b) => a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0);
      if (!equal(existing, next)) {
        for (const value of next) {
          const fields = { name: value.name, durationMinutes: value.duration_minutes, enabled: value.enabled };
          if (!own.has(value.id!)) await tx.insert(services).values({ id: value.id!, tenantId, ...fields });
          else if (!equal(own.get(value.id!), value)) await tx.update(services).set(fields).where(and(eq(services.tenantId, tenantId), eq(services.id, value.id!)));
        }
        const { cutoff } = await databaseTime(tx);
        await this.update(tx, tenantId, version, {}, cutoff);
        await this.action(tx, tenantId, 'SERVICES_REPLACED', cutoff);
      }
      return readTenantView(tx, tenantId);
    });
  }

  replaceSchedule(tenantId: string, version: string, input: ScheduleReplacement): Promise<TenantView> {
    return this.run(async (tx) => {
      const previous = await this.configured(tx, tenantId, version);
      // JSONB key order is not a domain difference; compare to the canonical
      // projection with fixed object keys, never JSON.stringify(raw jsonb).
      const current = (await readTenantView(tx, tenantId)).config;
      const next = { schedule: input.schedule, minimumLeadMinutes: input.minimum_lead_minutes, horizonDays: input.horizon_days,
        slotStepMinutes: input.slot_step_minutes, bufferMinutes: input.buffer_minutes, closeOnPublicHolidays: input.close_on_public_holidays };
      const old = { ...next, schedule: current.schedule, minimumLeadMinutes: previous.minimumLeadMinutes, horizonDays: previous.horizonDays,
        slotStepMinutes: previous.slotStepMinutes, bufferMinutes: previous.bufferMinutes, closeOnPublicHolidays: previous.closeOnPublicHolidays };
      if (!equal(old, next)) {
        const { cutoff } = await databaseTime(tx);
        await this.update(tx, tenantId, version, next, cutoff);
        await this.action(tx, tenantId, 'SCHEDULE_REPLACED', cutoff);
      }
      return readTenantView(tx, tenantId);
    });
  }

  private async configured(tx: TenantTransaction, tenantId: string, version: string): Promise<ConfigRow> {
    await lockTenantRows(tx, tenantId);
    const row = (await tx.execute<ConfigRow>(sql`SELECT config_version::text AS version,lifecycle,display_name AS "displayName",mode,
      voice_phone AS "voicePhone",voice_profile_ref AS "voiceProfileRef",agent_ref AS "agentRef",agent_profile_ref AS "agentProfileRef",
      calendar_ref AS "calendarRef",calendar_profile_ref AS "calendarProfileRef",employee_phone AS "employeePhone",sms_profile_ref AS "smsProfileRef",
      max_ai_seconds AS "maxAiSeconds",allowed_contact_countries AS "allowedContactCountries",schedule,
      minimum_lead_minutes AS "minimumLeadMinutes",horizon_days AS "horizonDays",slot_step_minutes AS "slotStepMinutes",
      buffer_minutes AS "bufferMinutes",close_on_public_holidays AS "closeOnPublicHolidays"
      FROM public.tenant_config WHERE tenant_id=${tenantId} AND (lifecycle='CONFIGURED' OR erase_after>clock_timestamp())`)).rows[0];
    if (row === undefined) throw new TenantAdminError('TENANT_NOT_FOUND');
    if (row.lifecycle !== 'CONFIGURED') throw new TenantAdminError('TENANT_NOT_SERVICEABLE');
    if (row.version !== version) throw new TenantAdminError('CONFIG_VERSION_CONFLICT', row.version);
    return row;
  }
  private async resourceGuards(tx: TenantTransaction, tenantId: string, old: TenantSettings, next: TenantSettings): Promise<void> {
    const calendar = resourceChanged(old, next, 'CALENDAR');
    const ai = resourceChanged(old, next, 'VOICE') || resourceChanged(old, next, 'AGENT');
    if (!calendar && !ai) return;
    const state = (await tx.execute<{ call: string; booking: string; aiUnfinished: boolean; bookingUnfinished: boolean }>(sql`SELECT
      c.state AS call,b.state AS booking,EXISTS(SELECT 1 FROM public.call_sessions WHERE tenant_id=${tenantId}
        AND ai_state IN ('ADMITTED','ACTIVE','END_UNCONFIRMED')) AS "aiUnfinished",
      EXISTS(SELECT 1 FROM public.operations WHERE tenant_id=${tenantId} AND kind='BOOKING' AND status IN ('PENDING','UNCERTAIN')) AS "bookingUnfinished"
      FROM public.call_gates c JOIN public.booking_gates b USING(tenant_id) WHERE c.tenant_id=${tenantId}`)).rows[0];
    if (state === undefined) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    if ((calendar && (state.booking !== 'IDLE' || state.bookingUnfinished)) || (ai && (state.call !== 'IDLE' || state.aiUnfinished))) {
      throw new TenantAdminError('RESOURCE_CHANGE_BLOCKED');
    }
  }
  private async update(tx: TenantTransaction, tenantId: string, version: string, changes: Partial<typeof tenantConfig.$inferInsert>, cutoff: string): Promise<void> {
    const result = await tx.update(tenantConfig).set({ ...changes, configVersion: sql`${tenantConfig.configVersion}+1`, updatedAt: sql`${cutoff}::timestamptz` })
      .where(and(eq(tenantConfig.tenantId, tenantId), eq(tenantConfig.lifecycle, 'CONFIGURED'), eq(tenantConfig.configVersion, BigInt(version)))).returning({ id: tenantConfig.tenantId });
    if (result.length !== 1) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
  }
  private async action(tx: TenantTransaction, tenantId: string, action: 'CONFIG_CHANGED' | 'SERVICES_REPLACED' | 'SCHEDULE_REPLACED', cutoff: string): Promise<void> {
    await tx.execute(sql`INSERT INTO public.admin_actions (action_id,tenant_id,actor,action,occurred_at,expires_at)
      VALUES (${randomUUID()},${tenantId},'ADMIN',${action},${cutoff}::timestamptz,${cutoff}::timestamptz+interval '168 hours')`);
  }
  private async run<T>(body: (tx: TenantTransaction) => Promise<T>): Promise<T> {
    try {
      if (!this.#available) throw new Error();
      return await poolTransaction(this.pool, body);
    } catch (error: unknown) {
      if (error instanceof TenantAdminError) throw error;
      if (resourceUnique(error)) throw new TenantAdminError('RESOURCE_IN_USE');
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }
}
