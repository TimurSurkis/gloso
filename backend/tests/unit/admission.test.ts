import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AdmitCall } from '../../src/modules/calls/application/admit-call.js';
import type { CallAdmissionRepository } from '../../src/modules/calls/application/admit-call.js';
import { AdmissionError } from '../../src/modules/calls/domain/admission.js';
import type { AdmissionResult } from '../../src/modules/calls/domain/admission.js';
import { tenantStatusSnapshotSchema } from '../../src/modules/access/application/tenant-status.js';
import type { LocalAdmissionReadiness, TenantStatusRepository, TenantStatusSnapshot } from '../../src/modules/access/application/tenant-status.js';
import type { HolidayCalendar } from '../../src/modules/scheduling/domain/holiday-calendar.js';
import { HolidayCoverageUnavailable } from '../../src/modules/scheduling/domain/holiday-calendar.js';
import { TenantAdminError } from '../../src/modules/tenants/domain/tenant.js';

const NOW = new Date('2026-11-30T10:00:00.000Z');
const tenantId = randomUUID();
const emptySchedule = { schema_version: 1 as const,
  weekly: { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] }, exceptions: [] };

function snapshot(overrides: Partial<TenantStatusSnapshot> = {}): TenantStatusSnapshot {
  return tenantStatusSnapshotSchema.parse({
    tenantId, lifecycle: 'CONFIGURED', configVersion: '7', admissionPaused: false,
    settings: { mode: 'RELAY', voicePhone: '+15005550006', voiceProfileRef: 'mock', agentRef: 'mock-agent-demo',
      agentProfileRef: 'mock', calendarRef: null, calendarProfileRef: null, employeePhone: '+15005550006', smsProfileRef: 'mock' },
    schedule: emptySchedule, horizonDays: 14, closeOnPublicHolidays: true, enabledServiceCount: 0, maxAiSeconds: 180,
    pilot: { activatedAt: '2026-11-30T09:00:00.000Z', endsAt: '2026-12-14T09:00:00.000Z', minutesLimit: 40, usedMinutes: '3', usageUnresolved: false },
    callGate: { state: 'IDLE', ownerVersion: '0' }, bookingGate: { state: 'IDLE', ownerVersion: '0', operationId: null },
    now: NOW, ...overrides });
}

const identity = { tenantId, providerProfileRef: 'fixture', providerIncomingIdentity: 'CAfixture000000000000000000000001' };
const ready: LocalAdmissionReadiness = { checkAdmission: async () => ({ status: 'READY' }) };
const calendar: HolidayCalendar = { holiday: () => ({ status: 'KNOWN', isHoliday: false, datasetVersion: 'test' }) };

function repository(result: AdmissionResult | Error = { status: 'ADMITTED', callId: randomUUID(),
  startOwnerToken: randomUUID(), expiresAt: NOW, aiDeadlineAt: NOW, maxAiSeconds: 180 }): CallAdmissionRepository & { admit: ReturnType<typeof vi.fn> } {
  return { admit: vi.fn(async () => { if (result instanceof Error) throw result; return result; }) } as never;
}

function status(snapshotValue: TenantStatusSnapshot | Error): TenantStatusRepository {
  return { read: async () => { if (snapshotValue instanceof Error) throw snapshotValue; return snapshotValue; } };
}

describe('AdmitCall trusted identity and dependency boundaries', () => {
  it('rejects malformed trusted identities without touching storage', async () => {
    const admission = repository(); const read = vi.fn();
    const useCase = new AdmitCall({ read } as never, admission, ready, calendar);
    for (const bad of [null, {}, { ...identity, tenantId: 'not-a-uuid' }, { ...identity, providerProfileRef: 'Bad Profile' },
      { ...identity, providerIncomingIdentity: 'has space' }, { ...identity, extra: 'x' }]) {
      await expect(useCase.execute(bad)).rejects.toMatchObject({ code: 'ADMISSION_INVALID' });
    }
    expect(read).not.toHaveBeenCalled(); expect(admission.admit).not.toHaveBeenCalled();
  });

  it('maps an unknown/erased tenant to a no-row TENANT_UNAVAILABLE refusal', async () => {
    const admission = repository();
    const useCase = new AdmitCall(status(new TenantAdminError('TENANT_NOT_FOUND')), admission, ready, calendar);
    await expect(useCase.execute(identity)).resolves.toEqual({ status: 'REJECTED', reason: 'TENANT_UNAVAILABLE', callId: null });
    expect(admission.admit).not.toHaveBeenCalled();
  });

  it('maps an offboarding tenant to a no-row refusal before readiness', async () => {
    const admission = repository(); const check = vi.fn(async () => ({ status: 'READY' as const }));
    const useCase = new AdmitCall(status(snapshot({ lifecycle: 'OFFBOARDING' })), admission, { checkAdmission: check }, calendar);
    await expect(useCase.execute(identity)).resolves.toEqual({ status: 'REJECTED', reason: 'TENANT_OFFBOARDING', callId: null });
    expect(check).not.toHaveBeenCalled(); expect(admission.admit).not.toHaveBeenCalled();
  });

  it('fails closed without a durable row when readiness is unavailable or throws', async () => {
    const admission = repository();
    const unavailable = new AdmitCall(status(snapshot()), admission,
      { checkAdmission: async () => ({ status: 'UNAVAILABLE' }) }, calendar);
    await expect(unavailable.execute(identity)).resolves.toEqual({ status: 'DEPENDENCY_UNAVAILABLE' });
    const thrown = new AdmitCall(status(snapshot()), admission,
      { checkAdmission: async () => { throw new Error('raw'); } }, calendar);
    await expect(thrown.execute(identity)).resolves.toEqual({ status: 'DEPENDENCY_UNAVAILABLE' });
    expect(admission.admit).not.toHaveBeenCalled();
  });

  it('checks holiday coverage only for a route that can reach Calendar', async () => {
    const admission = repository();
    const unavailable: HolidayCalendar = { holiday: () => { throw new HolidayCoverageUnavailable(); } };
    const calendarSnapshot = snapshot({ enabledServiceCount: 1, settings: { ...snapshot().settings, mode: 'CALENDAR',
      calendarRef: 'fixture@example.invalid', calendarProfileRef: 'mock' } });
    const calendarUseCase = new AdmitCall(status(calendarSnapshot), admission, ready, unavailable);
    await expect(calendarUseCase.execute(identity)).resolves.toEqual({ status: 'DEPENDENCY_UNAVAILABLE' });
    expect(admission.admit).not.toHaveBeenCalled();

    // Empty catalog or booking recovery is surely Relay: coverage is not needed.
    const relayUseCase = new AdmitCall(status(snapshot({ enabledServiceCount: 0,
      settings: { ...snapshot().settings, mode: 'CALENDAR', calendarRef: 'fixture@example.invalid', calendarProfileRef: 'mock' } })),
      admission, ready, unavailable);
    await expect(relayUseCase.execute(identity)).resolves.toMatchObject({ status: 'ADMITTED' });
  });

  it('passes the validated trusted identity to the repository and returns its decision', async () => {
    const result: AdmissionResult = { status: 'ADMITTED', callId: randomUUID(), startOwnerToken: randomUUID(),
      expiresAt: NOW, aiDeadlineAt: NOW, maxAiSeconds: 180 };
    const admission = repository(result);
    const useCase = new AdmitCall(status(snapshot()), admission, ready, calendar);
    await expect(useCase.execute(identity)).resolves.toEqual(result);
    expect(admission.admit).toHaveBeenCalledWith(identity);
  });

  it('maps unexpected repository failures to DEPENDENCY_UNAVAILABLE but preserves contract errors', async () => {
    const broken = new AdmitCall(status(snapshot()), repository(new Error('raw')), ready, calendar);
    await expect(broken.execute(identity)).resolves.toEqual({ status: 'DEPENDENCY_UNAVAILABLE' });
    const invalid = new AdmitCall(status(snapshot()), repository(new AdmissionError('ADMISSION_FAILED')), ready, calendar);
    await expect(invalid.execute(identity)).rejects.toMatchObject({ code: 'ADMISSION_FAILED' });
  });
});
