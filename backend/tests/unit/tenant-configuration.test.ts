import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { patchTenantParser, createTenantParser } from '../../src/modules/tenants/application/validation.js';
import { replaceScheduleSchema, replaceServicesSchema } from '../../src/modules/tenants/application/configuration-input.js';
import { MutateTenant } from '../../src/modules/tenants/application/mutate-tenant.js';
import type { TenantMutationRepository } from '../../src/modules/tenants/application/mutate-tenant.js';
import { inputError } from '../../src/modules/tenants/application/input-error.js';
import type { ResourceAssignmentVerifier } from '../../src/modules/tenants/application/create-tenant.js';

const profiles = { voice: ['local'], agent: ['local'], calendar: ['local'], sms: ['local'] };
const weekly = () => ({ '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] });
const schedule = () => ({ schema_version: 1, weekly: weekly(), exceptions: [] });

describe('canonical Admin configuration input', () => {
  it('normalizes only provided patch fields, without applying create defaults', () => {
    expect(() => patchTenantParser(profiles)({ expected_config_version: '0', changes: { display_name: undefined } })).toThrow('INVALID_REQUEST');
    expect(patchTenantParser(profiles)({ expected_config_version: '0', changes: { display_name: ' Fixture ', allowed_contact_countries: ['PL', 'DE'] } }))
      .toEqual({ expectedVersion: '0', changes: { displayName: 'Fixture', allowedContactCountries: ['DE', 'PL'] } });
    expect(patchTenantParser(profiles)({ expected_config_version: '2', changes: { agent_ref: null, agent_profile_ref: null } })).toEqual({ expectedVersion: '2', changes: { agentRef: null, agentProfileRef: null } });
  });
  it.each([
    {}, { expected_config_version: '0', changes: {} }, { expected_config_version: 0, changes: { mode: 'RELAY' } },
    { expected_config_version: '0', changes: { admission_paused: true } }, { expected_config_version: '0', changes: { usage: 0 } },
    { expected_config_version: '0', changes: { voice_phone: '+15005550006' } },
    { expected_config_version: '0', changes: { calendar_ref: null, calendar_profile_ref: 'local' } },
    { expected_config_version: '0', changes: { employee_phone: 'invalid' } },
  ])('rejects partial pair/unknown fields/coercion/empty patch %#', (body) => {
    expect(() => patchTenantParser(profiles)(body)).toThrow('INVALID_REQUEST');
  });
  it('merges only adjacent daily intervals, preserving real breaks and canonical date ordering', () => {
    const result = replaceScheduleSchema.parse({ expected_config_version: '0', minimum_lead_minutes: 60, horizon_days: 14,
      slot_step_minutes: 7, buffer_minutes: 0, close_on_public_holidays: true,
      schedule: { ...schedule(), weekly: { ...weekly(), '1': [{ start: '13:00', end: '17:00' }, { start: '10:00', end: '12:00' }, { start: '08:00', end: '10:00' }],
        '7': [{ start: '22:00', end: '24:00' }] }, exceptions: [{ date: '2028-02-29', intervals: [] }, { date: '0001-01-01', intervals: [] }] } });
    expect(result.schedule.weekly['1']).toEqual([{ start: '08:00', end: '12:00' }, { start: '13:00', end: '17:00' }]);
    expect(result.schedule.weekly['7']).toEqual([{ start: '22:00', end: '24:00' }]);
    expect(result.schedule.exceptions.map((value) => value.date)).toEqual(['0001-01-01', '2028-02-29']);
    expect(result.slot_step_minutes).toBe(7);
  });
  it.each([
    { schema_version: '1', weekly: weekly(), exceptions: [] }, { schema_version: 1, weekly: {}, exceptions: [] },
    { ...schedule(), weekly: { ...weekly(), '8': [] } },
    { ...schedule(), weekly: { ...weekly(), '1': [{ start: '22:00', end: '02:00' }] } },
    { ...schedule(), weekly: { ...weekly(), '1': [{ start: '24:00', end: '24:00' }] } },
    { ...schedule(), weekly: { ...weekly(), '1': [{ start: '08:00', end: '08:00' }] } },
    { ...schedule(), weekly: { ...weekly(), '1': [{ start: '08:00', end: '12:00' }, { start: '11:00', end: '13:00' }] } },
    { ...schedule(), weekly: { ...weekly(), '1': [{ start: '08:00', end: '12:00' }, { start: '08:00', end: '12:00' }] } },
    { ...schedule(), weekly: { ...weekly(), '1': Array.from({ length: 9 }, () => ({ start: '08:00', end: '09:00' })) } },
    { ...schedule(), exceptions: [{ date: '2027-02-29', intervals: [] }] },
    { ...schedule(), exceptions: [{ date: '0000-01-01', intervals: [] }] },
    { ...schedule(), exceptions: [{ date: '2027-01-01', intervals: [] }, { date: '2027-01-01', intervals: [] }] },
    { ...schedule(), exceptions: [{ date: '2027-01-01', intervals: [], PII_SENTINEL: true }] },
  ])('rejects invalid/overnight/overlapping/non-strict schedule %#', (value) => {
    const parsed = replaceScheduleSchema.safeParse({ expected_config_version: '0', schedule: value,
      minimum_lead_minutes: 60, horizon_days: 14, slot_step_minutes: 30, buffer_minutes: 0, close_on_public_holidays: true });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(JSON.stringify(inputError(parsed.error.issues))).not.toContain('PII_SENTINEL');
  });
  it('requires complete replacement parameters and rejects duplicate service IDs without exposing indexes', () => {
    expect(replaceScheduleSchema.safeParse({ expected_config_version: '0', schedule: schedule() }).success).toBe(false);
    const service = { id: randomUUID(), name: 'Fixture', duration_minutes: 45, enabled: true };
    const result = replaceServicesSchema.safeParse({ expected_config_version: '0', services: [service, service] });
    expect(result.success).toBe(false);
    if (!result.success) expect(inputError(result.error.issues).invalidFields).toEqual([{ field: 'services[].id', code: 'DUPLICATE' }]);
    expect(replaceServicesSchema.parse({ expected_config_version: '0', services: [{ ...service, id: null, name: '  Fixture 🚗 ' }] }).services[0]?.name).toBe('Fixture 🚗');
    expect(replaceServicesSchema.safeParse({ expected_config_version: '0', services: [{ ...service, duration_minutes: '45' }] }).success).toBe(false);
  });
});

describe('configuration orchestration: verifier only outside repository transactions', () => {
  it('does not reverify unchanged bindings, and verifies changed identities using independent snapshots', async () => {
    const previous = createTenantParser(profiles)({ display_name: 'Fixture', mode: 'RELAY', agent_ref: 'old', agent_profile_ref: 'local' });
    const repository = { preflight: vi.fn<TenantMutationRepository['preflight']>(async () => previous), patch: vi.fn<TenantMutationRepository['patch']>(),
      replaceServices: vi.fn<TenantMutationRepository['replaceServices']>(), replaceSchedule: vi.fn<TenantMutationRepository['replaceSchedule']>() };
    const verify = vi.fn<ResourceAssignmentVerifier['verify']>(async (resource) => ({ status: 'VERIFIED_FOR_ASSIGNMENT', resource: { ...resource } }));
    const useCase = new MutateTenant(repository, { verify }, profiles); const id = randomUUID();
    await useCase.patch(id, { expected_config_version: '0', changes: { agent_ref: 'old', agent_profile_ref: 'local' } });
    expect(verify).not.toHaveBeenCalled();
    const body = { expected_config_version: '0', changes: { agent_ref: 'new', agent_profile_ref: 'local' } };
    const pending = useCase.patch(id, body); body.changes.agent_ref = 'mutated'; await pending;
    expect(verify).toHaveBeenCalledExactlyOnceWith({ kind: 'AGENT', id: 'new', profile: 'local' });
    expect(repository.patch).toHaveBeenLastCalledWith(id, '0', { agentRef: 'new', agentProfileRef: 'local' }, [{ kind: 'AGENT', id: 'new', profile: 'local' }]);
  });
});
