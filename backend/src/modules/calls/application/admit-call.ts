import { z } from 'zod';
import { tenantIdSchema } from '../../tenants/application/validation.js';
import { TenantAdminError } from '../../tenants/domain/tenant.js';
import { checkHolidayCoverage } from '../../scheduling/application/holiday-coverage.js';
import type { HolidayCalendar } from '../../scheduling/domain/holiday-calendar.js';
import { computeAdmissionBlockers, configurationCompleteFor, surelyRelayRoute } from '../../access/application/tenant-status.js';
import type { LocalAdmissionReadiness, TenantStatusRepository, TenantStatusSnapshot } from '../../access/application/tenant-status.js';
import { AdmissionError, assertFreshAdmission } from '../domain/admission.js';
import type { AdmissionResult, TrustedAdmission, VerifiedAdmissionSource } from '../domain/admission.js';

/**
 * Internal new-AI admission (R-01 §4, R-05 §5). A verified provider adapter
 * must supply the trusted identity. Local
 * readiness and tenant holiday coverage are evaluated before the admission
 * transaction; the repository re-evaluates DB blockers atomically under the
 * tenant lock. A dependency failure is fail-closed and creates no row.
 */

const profileRefSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const incomingIdentitySchema = z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/);
const trustedAdmissionSchema = z.object({ tenantId: tenantIdSchema, providerProfileRef: profileRefSchema,
  providerIncomingIdentity: incomingIdentitySchema }).strict();

export interface CallAdmissionRepository { admit(trusted: TrustedAdmission): Promise<AdmissionResult> }

export class AdmitCall {
  constructor(private readonly status: TenantStatusRepository, private readonly admission: CallAdmissionRepository,
    private readonly readiness: LocalAdmissionReadiness, private readonly holidays: HolidayCalendar) {}

  async execute(identity: unknown, source?: VerifiedAdmissionSource): Promise<AdmissionResult> {
    let trusted: TrustedAdmission;
    try { trusted = trustedAdmissionSchema.parse(identity); }
    catch { throw new AdmissionError('ADMISSION_INVALID'); }
    if (source !== undefined) assertFreshAdmission(source.occurredAt, new Date());

    let snapshot: TenantStatusSnapshot;
    try { snapshot = await this.status.read(trusted.tenantId); }
    catch (error: unknown) {
      if (error instanceof TenantAdminError && error.code === 'TENANT_NOT_FOUND')
        return { status: 'REJECTED', reason: 'TENANT_UNAVAILABLE', callId: null };
      return { status: 'DEPENDENCY_UNAVAILABLE' };
    }

    const complete = configurationCompleteFor(snapshot);
    if (computeAdmissionBlockers(snapshot, complete, snapshot.now).includes('TENANT_OFFBOARDING'))
      return { status: 'REJECTED', reason: 'TENANT_OFFBOARDING', callId: null };

    // A new AI session is never admitted on an unknown/unavailable dependency.
    // The status route reports the same tenant-specific 503 without a hidden
    // tenth blocker or a fake allowed=true.
    try {
      if (!surelyRelayRoute(snapshot)) {
        checkHolidayCoverage({ now: snapshot.now, horizonDays: snapshot.horizonDays,
          closeOnPublicHolidays: snapshot.closeOnPublicHolidays,
          exceptionDates: snapshot.schedule.exceptions.map((exception) => exception.date), calendar: this.holidays });
      }
      const readiness = await this.readiness.checkAdmission({ tenantId: snapshot.tenantId, mode: snapshot.settings.mode,
        configurationComplete: complete, voiceProfileRef: snapshot.settings.voiceProfileRef,
        agentProfileRef: snapshot.settings.agentProfileRef, calendarProfileRef: snapshot.settings.calendarProfileRef,
        smsProfileRef: snapshot.settings.smsProfileRef });
      if (readiness.status !== 'READY') return { status: 'DEPENDENCY_UNAVAILABLE' };
    } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }

    try { return await this.admission.admit(source === undefined ? trusted : { ...trusted, source }); }
    catch (error: unknown) {
      if (error instanceof AdmissionError) throw error;
      return { status: 'DEPENDENCY_UNAVAILABLE' };
    }
  }
}
