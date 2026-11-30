import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TenantAdminError } from '../../src/modules/tenants/domain/tenant.js';
import { ADMISSION_BLOCKERS, ReadTenantStatus, computeAdmissionBlockers, tenantStatusSchema,
  tenantStatusSnapshotSchema } from '../../src/modules/access/application/tenant-status.js';
import type { AdmissionBlocker, LocalAdmissionReadiness, TenantStatusSnapshot } from '../../src/modules/access/application/tenant-status.js';
import type { HolidayCalendar } from '../../src/modules/scheduling/domain/holiday-calendar.js';
import { PolishHolidayCalendar } from '../../src/infrastructure/polish-holidays.js';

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
    pilot: { activatedAt: '2026-11-01T10:00:00.000Z', endsAt: '2026-11-15T10:00:00.000Z', minutesLimit: 40, usedMinutes: '3', usageUnresolved: false },
    callGate: { state: 'IDLE', ownerVersion: '0' }, bookingGate: { state: 'IDLE', ownerVersion: '0', operationId: null },
    now: NOW, ...overrides });
}

// Pilot NOT expired by default for admission tests: pick `now` before ends_at.
function activeSnapshot(overrides: Partial<TenantStatusSnapshot> = {}): TenantStatusSnapshot {
  return snapshot({ pilot: { activatedAt: '2026-11-30T09:00:00.000Z', endsAt: '2026-12-14T09:00:00.000Z', minutesLimit: 40, usedMinutes: '3', usageUnresolved: false }, ...overrides });
}

const ready: LocalAdmissionReadiness = { checkAdmission: async () => ({ status: 'READY' }) };
const notReady: LocalAdmissionReadiness = { checkAdmission: async () => ({ status: 'UNAVAILABLE' }) };
const holidays: HolidayCalendar = new PolishHolidayCalendar();

function useCase(repo: TenantStatusSnapshot | Error, readiness: LocalAdmissionReadiness = ready, calendar: HolidayCalendar = holidays) {
  return new ReadTenantStatus({ read: async () => { if (repo instanceof Error) throw repo; return repo; } }, readiness, calendar);
}

describe('admission blockers: fixed order, independent sources, fail-closed', () => {
  it('enum order is exactly the schema order', () => {
    expect(ADMISSION_BLOCKERS).toEqual(['TENANT_OFFBOARDING', 'CONFIGURATION_INCOMPLETE', 'ADMIN_PAUSED', 'PILOT_NOT_ACTIVATED',
      'PILOT_EXPIRED', 'MINUTES_EXHAUSTED', 'AI_BUSY', 'CALL_RECOVERY_REQUIRED', 'USAGE_UNRESOLVED']);
  });

  it('emits every blocker in fixed order; unique; booking RECOVERY_REQUIRED never blocks AI', () => {
    const snap = activeSnapshot({ lifecycle: 'OFFBOARDING', admissionPaused: true,
      settings: { ...activeSnapshot().settings, mode: 'CALENDAR', calendarRef: null, calendarProfileRef: null }, // configuration incomplete for CALENDAR
      pilot: { activatedAt: '2026-10-01T00:00:00.000Z', endsAt: '2026-11-01T00:00:00.000Z', minutesLimit: 40, usedMinutes: '40', usageUnresolved: true },
      callGate: { state: 'BUSY', ownerVersion: '3' }, bookingGate: { state: 'RECOVERY_REQUIRED', ownerVersion: '9', operationId: randomUUID() } });
    const blockers = computeAdmissionBlockers(snap, false, NOW);
    expect(blockers).toEqual(['TENANT_OFFBOARDING', 'CONFIGURATION_INCOMPLETE', 'ADMIN_PAUSED', 'PILOT_EXPIRED',
      'MINUTES_EXHAUSTED', 'AI_BUSY', 'USAGE_UNRESOLVED']);
    expect(blockers).not.toContain('PILOT_NOT_ACTIVATED');
    expect(new Set(blockers).size).toBe(blockers.length);
    expect(blockers.length).toBeLessThanOrEqual(9);
    // order = schema order
    expect([...blockers].sort((a, b) => ADMISSION_BLOCKERS.indexOf(a as AdmissionBlocker) - ADMISSION_BLOCKERS.indexOf(b as AdmissionBlocker))).toEqual(blockers);
  });

  it('booking_gate RECOVERY_REQUIRED alone does not produce a blocker', () => {
    const snap = activeSnapshot({ bookingGate: { state: 'RECOVERY_REQUIRED', ownerVersion: '9', operationId: null } });
    expect(computeAdmissionBlockers(snap, true, NOW)).toEqual([]);
  });

  it('PILOT_NOT_ACTIVATED when not activated; no invented PILOT_EXPIRED', () => {
    const snap = activeSnapshot({ pilot: { activatedAt: null, endsAt: null, minutesLimit: 40, usedMinutes: '0', usageUnresolved: false } });
    expect(computeAdmissionBlockers(snap, true, NOW)).toEqual(['PILOT_NOT_ACTIVATED']);
  });

  it('now == ends_at is PILOT_EXPIRED; minutes_limit boundary; used_minutes may exceed', () => {
    const base = { activatedAt: '2026-11-01T00:00:00.000Z', endsAt: '2026-11-30T10:00:00.000Z', minutesLimit: 40, usedMinutes: '39', usageUnresolved: false };
    expect(computeAdmissionBlockers(activeSnapshot({ pilot: { ...base } }), true, NOW)).toContain('PILOT_EXPIRED');
    expect(computeAdmissionBlockers(activeSnapshot({ pilot: { ...base, endsAt: '2026-11-30T10:00:00.001Z', usedMinutes: '39' } }), true, NOW)).not.toContain('PILOT_EXPIRED');
    expect(computeAdmissionBlockers(activeSnapshot({ pilot: { ...base, endsAt: '2026-12-14T00:00:00.000Z', usedMinutes: '40' } }), true, NOW)).toContain('MINUTES_EXHAUSTED');
    expect(computeAdmissionBlockers(activeSnapshot({ pilot: { ...base, endsAt: '2026-12-14T00:00:00.000Z', usedMinutes: '42' } }), true, NOW)).toContain('MINUTES_EXHAUSTED');
    expect(computeAdmissionBlockers(activeSnapshot({ pilot: { ...base, endsAt: '2026-12-14T00:00:00.000Z', usedMinutes: '39' } }), true, NOW)).not.toContain('MINUTES_EXHAUSTED');
  });

  it('usage_unresolved fail-closed; configuration incomplete is not "pilot expired"; call gates', () => {
    const snap = activeSnapshot({ pilot: { activatedAt: '2026-11-30T09:00:00.000Z', endsAt: '2026-12-14T09:00:00.000Z', minutesLimit: 40, usedMinutes: '0', usageUnresolved: true },
      callGate: { state: 'RECOVERY_REQUIRED', ownerVersion: '1' } });
    expect(computeAdmissionBlockers(snap, true, NOW)).toEqual(['CALL_RECOVERY_REQUIRED', 'USAGE_UNRESOLVED']);
    expect(computeAdmissionBlockers(snap, true, NOW)).not.toContain('PILOT_EXPIRED');
    const incomplete = activeSnapshot();
    expect(computeAdmissionBlockers(incomplete, false, NOW)).toEqual(['CONFIGURATION_INCOMPLETE']);
  });
});

describe('TenantStatus DTO schema (closed, ordered, no PII/provider refs)', () => {
  const valid = { tenant_id: tenantId, lifecycle: 'CONFIGURED', config_version: '9223372036854775807', configuration_complete: true,
    pilot: { activated_at: '2026-11-30T09:00:00.000Z', ends_at: '2026-12-14T09:00:00.000Z', minutes_limit: 40, used_minutes: '3', usage_unresolved: false },
    admission: { allowed: true, blockers: [] }, call_gate: { state: 'IDLE', owner_version: '0' },
    booking_gate: { state: 'IDLE', owner_version: '1', operation_id: null } };

  it('accepts closed valid object', () => { expect(tenantStatusSchema.parse(valid)).toEqual(valid); });

  it('rejects unknown fields, wrong types, bad enums, non-decimal, duplicate blockers, >9, bad order output', () => {
    for (const bad of [
      { ...valid, extra: 1 }, { ...valid, pilot: { ...valid.pilot, extra: 1 } },
      { ...valid, admission: { allowed: true, blockers: [], extra: 1 } },
      { ...valid, call_gate: { state: 'IDLE', owner_version: '0', call_id: randomUUID() } }, // call ID forbidden
      { ...valid, call_gate: { state: 'BUSY', owner_version: '0', lease_until: NOW.toISOString() } },
      { ...valid, booking_gate: { state: 'IDLE', owner_version: '0', operation_id: null, owner_token: randomUUID() } }, // owner forbidden
      { ...valid, pilot: { ...valid.pilot, minutes_limit: 41 } }, { ...valid, pilot: { ...valid.pilot, used_minutes: '01' } },
      { ...valid, pilot: { ...valid.pilot, used_minutes: 3 } }, { ...valid, pilot: { ...valid.pilot, used_minutes: '9223372036854775808' } },
      { ...valid, config_version: '-1' }, { ...valid, config_version: '1.5' }, { ...valid, config_version: 7 },
      { ...valid, lifecycle: 'ERASED' }, { ...valid, tenant_id: 'nope' },
      { ...valid, admission: { allowed: true, blockers: ['ADMIN_PAUSED', 'ADMIN_PAUSED'] } },
      { ...valid, admission: { allowed: true, blockers: ['UNKNOWN_BLOCKER'] } },
      { ...valid, admission: { allowed: true, blockers: [...ADMISSION_BLOCKERS, 'AI_BUSY'] } },
      { ...valid, call_gate: { state: 'OTHER', owner_version: '0' } },
      { ...valid, provider_ref: 'x' }, { ...valid, pilot: null },
    ]) expect(tenantStatusSchema.safeParse(bad).success).toBe(false);
  });

  it('no provider refs, owners, lease, call id, operation fields, PII keys anywhere', () => {
    const json = JSON.stringify(valid);
    for (const needle of ['provider', 'calendar_ref', 'voice_', 'agent_', 'sms_', 'employee', 'phone', 'owner_token', 'lease', 'call_id',
      'callId', 'start_at', 'end_at', 'slot', 'name', 'problem']) expect(json).not.toContain(needle);
    // call_gate has only state+owner_version; booking adds operation_id only
    expect(Object.keys(valid.call_gate).sort()).toEqual(['owner_version', 'state']);
    expect(Object.keys(valid.booking_gate).sort()).toEqual(['operation_id', 'owner_version', 'state']);
  });
});

describe('ReadTenantStatus', () => {
  it('tenant id validation', async () => {
    await expect(useCase(activeSnapshot()).execute('nope')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(useCase(activeSnapshot()).execute(randomUUID().toUpperCase())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('allowed=true only when blockers empty AND local readiness established', async () => {
    const status = await useCase(activeSnapshot(), ready).execute(tenantId);
    expect(status.admission).toEqual({ allowed: true, blockers: [] });
    expect(status.tenant_id).toBe(tenantId); expect(status.config_version).toBe('7');
    expect(status.pilot).toMatchObject({ minutes_limit: 40, used_minutes: '3', usage_unresolved: false });
  });

  it('never fake allowed=true: readiness unavailable/throwing => 503; no hidden 10th blocker', async () => {
    await expect(useCase(activeSnapshot(), notReady).execute(tenantId)).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    const throwing: LocalAdmissionReadiness = { checkAdmission: async () => { throw new Error('provider down'); } };
    await expect(useCase(activeSnapshot(), throwing).execute(tenantId)).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('ordered blockers + allowed=false when readiness ok but blockers present', async () => {
    const snap = activeSnapshot({ admissionPaused: true, pilot: { activatedAt: '2026-11-30T09:00:00.000Z', endsAt: '2026-12-14T09:00:00.000Z', minutesLimit: 40, usedMinutes: '40', usageUnresolved: true } });
    const status = await useCase(snap, ready).execute(tenantId);
    expect(status.admission).toEqual({ allowed: false, blockers: ['ADMIN_PAUSED', 'MINUTES_EXHAUSTED', 'USAGE_UNRESOLVED'] });
  });

  it('CONFIGURATION_INCOMPLETE for selected mode (CALENDAR without calendar) — not "pilot expired"', async () => {
    const snap = activeSnapshot({ settings: { ...activeSnapshot().settings, mode: 'CALENDAR', calendarRef: null, calendarProfileRef: null }, enabledServiceCount: 2 });
    const status = await useCase(snap, ready).execute(tenantId);
    expect(status.admission.blockers).toContain('CONFIGURATION_INCOMPLETE'); expect(status.configuration_complete).toBe(false);
    expect(status.admission.blockers).not.toContain('PILOT_EXPIRED');
  });

  it('OFFBOARDING => TENANT_OFFBOARDING', async () => {
    const status = await useCase(activeSnapshot({ lifecycle: 'OFFBOARDING' }), ready).execute(tenantId);
    expect(status.lifecycle).toBe('OFFBOARDING'); expect(status.admission.blockers).toEqual(['TENANT_OFFBOARDING']); expect(status.admission.allowed).toBe(false);
  });

  it('tenant not found preserved; unknown repository error => 503; malformed snapshot => 503', async () => {
    await expect(useCase(new TenantAdminError('TENANT_NOT_FOUND')).execute(tenantId)).rejects.toMatchObject({ code: 'TENANT_NOT_FOUND' });
    await expect(useCase(new Error('db')).execute(tenantId)).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    const broken = new ReadTenantStatus({ read: async () => ({ ...activeSnapshot(), usedMinutes: 'x' }) as unknown as TenantStatusSnapshot }, ready, holidays);
    await expect(broken.execute(tenantId)).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });
});

describe('tenant-specific holiday coverage readiness', () => {
  const calendarSnap = (overrides: Partial<TenantStatusSnapshot> = {}) => activeSnapshot({
    settings: { ...activeSnapshot().settings, mode: 'CALENDAR', calendarRef: 'mock-calendar-x@example.invalid', calendarProfileRef: 'mock' },
    enabledServiceCount: 2, ...overrides });

  it('CALENDAR + non-empty enabled catalog + not recovery requires coverage; unknown year => 503 not allowed=true', async () => {
    // 2026-11-30 + 14 days stays in 2026; force horizon into unknown 2029
    const snap = calendarSnap({ horizonDays: 365, now: new Date('2028-12-30T10:00:00.000Z'),
      pilot: { activatedAt: '2026-11-30T09:00:00.000Z', endsAt: '2029-12-14T09:00:00.000Z', minutesLimit: 40, usedMinutes: '0', usageUnresolved: false } });
    await expect(useCase(snap, ready).execute(tenantId)).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('coverage satisfied for CALENDAR tenant (no required unknown year)', async () => {
    const status = await useCase(calendarSnap(), ready).execute(tenantId);
    expect(status.admission.allowed).toBe(true);
  });

  it('not checked for surely-Relay route: mode RELAY / booking recovery / empty enabled catalog', async () => {
    const neverCalled: HolidayCalendar = { holiday: () => { throw new Error('must not be called'); } };
    // surely relay via mode + unknown-year horizon would otherwise 503
    const far = { horizonDays: 365, now: new Date('2028-12-30T10:00:00.000Z'),
      pilot: { activatedAt: '2026-11-30T09:00:00.000Z', endsAt: '2029-12-14T09:00:00.000Z', minutesLimit: 40, usedMinutes: '0', usageUnresolved: false } };
    await expect(useCase(activeSnapshot(far), ready, neverCalled).execute(tenantId)).resolves.toMatchObject({ admission: { allowed: true } }); // mode RELAY
    await expect(useCase(calendarSnap({ ...far, bookingGate: { state: 'RECOVERY_REQUIRED', ownerVersion: '1', operationId: null } }), ready, neverCalled)
      .execute(tenantId)).resolves.toBeDefined(); // booking recovery => surely Relay
    await expect(useCase(calendarSnap({ ...far, enabledServiceCount: 0 }), ready, neverCalled).execute(tenantId)).resolves.toBeDefined(); // empty enabled catalog
  });

  it('explicit exception dates and close_on_public_holidays=false reduce required coverage', async () => {
    const snap = calendarSnap({ closeOnPublicHolidays: false, horizonDays: 365, now: new Date('2028-12-30T10:00:00.000Z'),
      pilot: { activatedAt: '2026-11-30T09:00:00.000Z', endsAt: '2029-12-14T09:00:00.000Z', minutesLimit: 40, usedMinutes: '0', usageUnresolved: false } });
    await expect(useCase(snap, ready).execute(tenantId)).resolves.toMatchObject({ admission: { allowed: true } });
  });
});
