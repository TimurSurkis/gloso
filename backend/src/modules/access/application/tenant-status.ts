import { z } from 'zod';
import { tenantIdSchema, expectedVersionSchema } from '../../tenants/application/validation.js';
import { inputError } from '../../tenants/application/input-error.js';
import { configurationComplete, TenantAdminError } from '../../tenants/domain/tenant.js';
import type { TenantSettings } from '../../tenants/domain/tenant.js';
import { scheduleViewSchema } from '../../tenants/application/tenant-view.js';
import { checkHolidayCoverage } from '../../scheduling/application/holiday-coverage.js';
import { HolidayCoverageUnavailable } from '../../scheduling/domain/holiday-calendar.js';
import type { HolidayCalendar } from '../../scheduling/domain/holiday-calendar.js';

/**
 * GET /admin/tenants/:id/status -> TenantStatus (R-05). Closed output
 * (`additionalProperties:false`); no provider refs, owners, lease, call ID,
 * visit contents or raw technical bodies; no invented zero usage; no fake
 * allowed=true. Consistent DB snapshot under the common tenant lock order;
 * local readiness + tenant holiday coverage evaluated outside any SQL tx.
 */

export const ADMISSION_BLOCKERS = ['TENANT_OFFBOARDING', 'CONFIGURATION_INCOMPLETE', 'ADMIN_PAUSED',
  'PILOT_NOT_ACTIVATED', 'PILOT_EXPIRED', 'MINUTES_EXHAUSTED', 'AI_BUSY', 'CALL_RECOVERY_REQUIRED', 'USAGE_UNRESOLVED'] as const;
export type AdmissionBlocker = typeof ADMISSION_BLOCKERS[number];
export const admissionBlockerSchema = z.enum(ADMISSION_BLOCKERS);

const instant = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const gateStateSchema = z.enum(['IDLE', 'BUSY', 'RECOVERY_REQUIRED']);

export const pilotStatusSchema = z.object({ activated_at: instant.nullable(), ends_at: instant.nullable(),
  minutes_limit: z.literal(40), used_minutes: expectedVersionSchema, usage_unresolved: z.boolean() }).strict();
export const callGateSchema = z.object({ state: gateStateSchema, owner_version: expectedVersionSchema }).strict();
export const bookingGateSchema = z.object({ state: gateStateSchema, owner_version: expectedVersionSchema,
  operation_id: tenantIdSchema.nullable() }).strict();
export const tenantStatusSchema = z.object({ tenant_id: tenantIdSchema,
  lifecycle: z.enum(['CONFIGURED', 'OFFBOARDING']), config_version: expectedVersionSchema,
  configuration_complete: z.boolean(), pilot: pilotStatusSchema,
  admission: z.object({ allowed: z.boolean(), blockers: z.array(admissionBlockerSchema).max(ADMISSION_BLOCKERS.length)
    .refine((values) => new Set(values).size === values.length)
    .refine((values) => values.every((value, index) => index === 0 || ADMISSION_BLOCKERS.indexOf(values[index - 1]!) < ADMISSION_BLOCKERS.indexOf(value))) }).strict()
    .refine((value) => value.allowed === (value.blockers.length === 0)),
  call_gate: callGateSchema, booking_gate: bookingGateSchema }).strict();
export type TenantStatus = z.infer<typeof tenantStatusSchema>;

const pilotSnapshotSchema = z.object({ activatedAt: instant.nullable(), endsAt: instant.nullable(),
  minutesLimit: z.number().int().min(1), usedMinutes: expectedVersionSchema, usageUnresolved: z.boolean() }).strict();
const gateSnapshotSchema = z.object({ state: gateStateSchema, ownerVersion: expectedVersionSchema }).strict();
const settingsSchema = z.object({ mode: z.enum(['CALENDAR', 'RELAY']),
  voicePhone: z.string().nullable(), voiceProfileRef: z.string().nullable(), agentRef: z.string().nullable(),
  agentProfileRef: z.string().nullable(), calendarRef: z.string().nullable(), calendarProfileRef: z.string().nullable(),
  employeePhone: z.string().nullable(), smsProfileRef: z.string().nullable() }).strict();

/** Consistent snapshot read in one locked transaction; never provider/lease/call linkage. */
export const tenantStatusSnapshotSchema = z.object({ tenantId: tenantIdSchema,
  lifecycle: z.enum(['CONFIGURED', 'OFFBOARDING']), configVersion: expectedVersionSchema, admissionPaused: z.boolean(),
  settings: settingsSchema, schedule: scheduleViewSchema, horizonDays: z.number().int().min(1).max(365),
  closeOnPublicHolidays: z.boolean(), enabledServiceCount: z.number().int().min(0),
  maxAiSeconds: z.number().int().min(1).max(3600),
  pilot: pilotSnapshotSchema, callGate: gateSnapshotSchema,
  bookingGate: z.object({ state: gateStateSchema, ownerVersion: expectedVersionSchema, operationId: tenantIdSchema.nullable() }).strict(),
  now: z.date().refine((value) => Number.isFinite(value.getTime())) }).strict();
export type TenantStatusSnapshot = z.infer<typeof tenantStatusSnapshotSchema>;

export interface TenantStatusRepository { read(tenantId: string): Promise<TenantStatusSnapshot> }

/** Admission-time local readiness. Constructed adapters are not readiness;
 * unknown/unavailable => fail-closed; never a hidden 10th blocker. */
export interface LocalAdmissionContext {
  readonly tenantId: string;
  readonly mode: 'CALENDAR' | 'RELAY';
  readonly configurationComplete: boolean;
  readonly voiceProfileRef: string | null;
  readonly agentProfileRef: string | null;
  readonly calendarProfileRef: string | null;
  readonly smsProfileRef: string | null;
}
export type LocalReadinessResult = { readonly status: 'READY' } | { readonly status: 'UNAVAILABLE' };
export interface LocalAdmissionReadiness {
  checkAdmission(context: LocalAdmissionContext): Promise<LocalReadinessResult>;
}

/** Fixed order = schema enum order; every source checked independently;
 * booking RECOVERY_REQUIRED never blocks AI (new inquiries go via Relay). */
export function computeAdmissionBlockers(snapshot: TenantStatusSnapshot, configurationCompleteValue: boolean, now: Date): AdmissionBlocker[] {
  const blockers = new Set<AdmissionBlocker>();
  if (snapshot.lifecycle === 'OFFBOARDING') blockers.add('TENANT_OFFBOARDING');
  if (!configurationCompleteValue) blockers.add('CONFIGURATION_INCOMPLETE');
  if (snapshot.admissionPaused) blockers.add('ADMIN_PAUSED');
  if (snapshot.pilot.activatedAt === null || snapshot.pilot.endsAt === null) blockers.add('PILOT_NOT_ACTIVATED');
  else if (now.getTime() >= Date.parse(snapshot.pilot.endsAt)) blockers.add('PILOT_EXPIRED');
  if (BigInt(snapshot.pilot.usedMinutes) >= BigInt(snapshot.pilot.minutesLimit)) blockers.add('MINUTES_EXHAUSTED');
  if (snapshot.callGate.state === 'BUSY') blockers.add('AI_BUSY');
  if (snapshot.callGate.state === 'RECOVERY_REQUIRED') blockers.add('CALL_RECOVERY_REQUIRED');
  if (snapshot.pilot.usageUnresolved) blockers.add('USAGE_UNRESOLVED');
  return ADMISSION_BLOCKERS.filter((blocker) => blockers.has(blocker));
}

/** Coverage is not checked for a surely-Relay route (R-06): mode RELAY,
 * booking RECOVERY_REQUIRED, or empty enabled catalog. */
export function surelyRelayRoute(snapshot: TenantStatusSnapshot): boolean {
  return snapshot.settings.mode !== 'CALENDAR' || snapshot.bookingGate.state === 'RECOVERY_REQUIRED' || snapshot.enabledServiceCount === 0;
}

export function configurationCompleteFor(snapshot: TenantStatusSnapshot): boolean {
  const settings: TenantSettings = { displayName: '', ...snapshot.settings, maxAiSeconds: 1, allowedContactCountries: null };
  return configurationComplete(settings);
}

export class ReadTenantStatus {
  constructor(private readonly repository: TenantStatusRepository, private readonly readiness: LocalAdmissionReadiness,
    private readonly holidays: HolidayCalendar) {}

  async execute(id: unknown): Promise<TenantStatus> {
    const parsed = tenantIdSchema.safeParse(id);
    if (!parsed.success) throw inputError(parsed.error.issues, 'id');
    let snapshot: TenantStatusSnapshot;
    try { snapshot = tenantStatusSnapshotSchema.parse(await this.repository.read(parsed.data)); }
    catch (error: unknown) { throw preserve(error); }

    const now = snapshot.now;
    const complete = configurationCompleteFor(snapshot);
    const blockers = computeAdmissionBlockers(snapshot, complete, now);

    // Tenant-specific readiness; unknown required coverage or unavailable
    // adapter => DEPENDENCY_UNAVAILABLE (503) for THIS tenant only; no blocker.
    try {
      if (!surelyRelayRoute(snapshot)) {
        checkHolidayCoverage({ now, horizonDays: snapshot.horizonDays, closeOnPublicHolidays: snapshot.closeOnPublicHolidays,
          exceptionDates: snapshot.schedule.exceptions.map((exception) => exception.date), calendar: this.holidays });
      }
      const readiness = await this.readiness.checkAdmission({ tenantId: snapshot.tenantId, mode: snapshot.settings.mode,
        configurationComplete: complete, voiceProfileRef: snapshot.settings.voiceProfileRef,
        agentProfileRef: snapshot.settings.agentProfileRef, calendarProfileRef: snapshot.settings.calendarProfileRef,
        smsProfileRef: snapshot.settings.smsProfileRef });
      if (readiness.status !== 'READY') throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    } catch (error: unknown) {
      if (error instanceof TenantAdminError && error.code === 'DEPENDENCY_UNAVAILABLE') throw error;
      if (error instanceof HolidayCoverageUnavailable) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }

    const status = { tenant_id: snapshot.tenantId, lifecycle: snapshot.lifecycle, config_version: snapshot.configVersion,
      configuration_complete: complete,
      pilot: { activated_at: snapshot.pilot.activatedAt, ends_at: snapshot.pilot.endsAt,
        minutes_limit: snapshot.pilot.minutesLimit, used_minutes: snapshot.pilot.usedMinutes, usage_unresolved: snapshot.pilot.usageUnresolved },
      admission: { allowed: blockers.length === 0, blockers },
      call_gate: { state: snapshot.callGate.state, owner_version: snapshot.callGate.ownerVersion },
      booking_gate: { state: snapshot.bookingGate.state, owner_version: snapshot.bookingGate.ownerVersion, operation_id: snapshot.bookingGate.operationId } };
    try { return tenantStatusSchema.parse(status); }
    catch { throw new TenantAdminError('DEPENDENCY_UNAVAILABLE'); }
  }
}

function preserve(error: unknown): TenantAdminError {
  if (error instanceof TenantAdminError) return error;
  return new TenantAdminError('DEPENDENCY_UNAVAILABLE');
}
