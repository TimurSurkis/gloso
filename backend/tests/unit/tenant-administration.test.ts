import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { CreateTenant, tenantCreateKey } from '../../src/modules/tenants/application/create-tenant.js';
import type { ResourceAssignmentVerifier, TenantCreationRepository } from '../../src/modules/tenants/application/create-tenant.js';
import { createTenantParser, expectedVersionSchema } from '../../src/modules/tenants/application/validation.js';
import { assignmentCandidates, configurationComplete } from '../../src/modules/tenants/domain/tenant.js';
import { ManagePilot } from '../../src/modules/access/application/manage-pilot.js';
import { WarsawPilotCalendar } from '../../src/infrastructure/warsaw-pilot.js';

const profiles = { voice: ['local'], agent: ['local'], calendar: ['local'], sms: ['local'] };
const input = { display_name: '  Fixture workshop 🚗  ', mode: 'RELAY' };
const complete = { ...input, voice_phone: '+15005550006', voice_profile_ref: 'local', agent_ref: 'fixture-agent',
  agent_profile_ref: 'local', employee_phone: '+15005550006', sms_profile_ref: 'local' };

describe('strict internal tenant configuration and create-key validation', () => {
  it('normalizes partial settings without enabling or activating anything', () => {
    expect(createTenantParser(profiles)(input)).toEqual({ displayName: 'Fixture workshop 🚗', mode: 'RELAY',
      voicePhone: null, voiceProfileRef: null, agentRef: null, agentProfileRef: null, calendarRef: null,
      calendarProfileRef: null, employeePhone: null, smsProfileRef: null, maxAiSeconds: 180, allowedContactCountries: null });
  });
  it('uses full phone metadata and sorted ISO country metadata, independently of employee country', () => {
    const settings = createTenantParser(profiles)({ ...complete, allowed_contact_countries: ['PL', 'DE'], employee_phone: '512345678' });
    expect(settings.employeePhone).toBe('+48512345678');
    expect(settings.allowedContactCountries).toEqual(['DE', 'PL']);
    expect(configurationComplete(settings)).toBe(true);
    expect(configurationComplete({ ...settings, mode: 'CALENDAR' })).toBe(false);
    expect(configurationComplete({ ...settings, mode: 'CALENDAR', calendarRef: 'fixture@example.invalid', calendarProfileRef: 'local' })).toBe(true);
    expect(assignmentCandidates(settings)).toHaveLength(2);
  });
  it.each([
    { ...input, voice_phone: '+15005550006' }, { ...input, voice_profile_ref: 'local' },
    { ...input, agent_ref: null, agent_profile_ref: 'local' },
    { ...input, calendar_ref: 'primary', calendar_profile_ref: 'local' },
    { ...input, calendar_ref: 'https://example.invalid/calendar', calendar_profile_ref: 'local' },
    { ...input, sms_profile_ref: 'unknown' }, { ...input, employee_phone: 'call +15005550006 now' },
    { ...input, employee_phone: '+15005550006 ext. 1' }, { ...input, employee_phone: '+481234' },
    { ...input, employee_phone: '0048512345678' }, { ...input, max_ai_seconds: '180' },
    { ...input, max_ai_seconds: true }, { ...input, max_ai_seconds: 3601 },
    { ...input, display_name: ' ' }, { ...input, display_name: 'x\ud800' }, { ...input, display_name: 'x\0x' },
    { ...input, allowed_contact_countries: [] }, { ...input, allowed_contact_countries: ['pl'] },
    { ...input, allowed_contact_countries: ['XX'] }, { ...input, allowed_contact_countries: ['PL', 'PL'] },
    { ...input, caller_name: 'PII_SENTINEL' }, { ...input, schedule: {} }, { ...input, admission_paused: false },
  ])('rejects non-contract settings without raw Zod errors %#', (body) => {
    try { createTenantParser(profiles)(body); throw new Error('TEST_SHOULD_REJECT'); }
    catch (error: unknown) {
      expect(error).toMatchObject({ message: 'INVALID_REQUEST', code: 'INVALID_REQUEST' });
      expect(error).not.toHaveProperty('issues'); expect(error).not.toHaveProperty('cause');
    }
  });
  it('counts Unicode code points and snapshots server profile allowlists', () => {
    const allowlist = { voice: ['local'], agent: ['local'], calendar: ['local'], sms: ['local'] };
    const parse = createTenantParser(allowlist); allowlist.sms.push('later');
    expect(parse({ ...input, display_name: '🚗'.repeat(160) }).displayName).toHaveLength(320);
    expect(() => parse({ ...input, display_name: '🚗'.repeat(161) })).toThrow('INVALID_REQUEST');
    expect(() => parse({ ...input, sms_profile_ref: 'later' })).toThrow('INVALID_REQUEST');
  });
  it('hashes only the canonical technical create key with exact domain separation', () => {
    const header = `1795946400:${randomUUID()}`;
    const key = tenantCreateKey(header);
    expect(key.issuedSeconds).toBe('1795946400');
    expect(Buffer.from(key.digest)).toEqual(createHash('sha256').update(`admin:create-tenant:v1:${header}`).digest());
    expect(() => tenantCreateKey(undefined)).toThrow('IDEMPOTENCY_KEY_REQUIRED');
  });
  it.each([null, 0, '', '01:00000000-0000-4000-8000-000000000000', '123:BAD', 'a'.repeat(65)])('rejects invalid create header %s', (header) => {
    expect(() => tenantCreateKey(header)).toThrow(/^INVALID_REQUEST$/);
  });
  it.each(['', '-1', '00', '1e3', '1.0', '9223372036854775808', '9'.repeat(100), 'PII_SENTINEL'])('rejects bad bigint without throwing a conversion error %s', (value) => {
    expect(expectedVersionSchema.safeParse(value).success).toBe(false);
  });
});

describe('trusted Admin orchestration; no transport registered', () => {
  const make = () => {
    const repository = { inspectKey: vi.fn<TenantCreationRepository['inspectKey']>(async () => null),
      create: vi.fn<TenantCreationRepository['create']>(async () => ({ status: 'CREATED', tenantId: randomUUID() })) };
    const verifier = { verify: vi.fn<ResourceAssignmentVerifier['verify']>(async (resource) => ({ status: 'VERIFIED_FOR_ASSIGNMENT', resource })) };
    return { repository, verifier, useCase: new CreateTenant(repository, verifier, profiles), key: `1795946400:${randomUUID()}` };
  };
  it('validates before key lookup, and replay skips resource verification even for changed valid settings', async () => {
    const d = make();
    await expect(d.useCase.execute(d.key, { ...input, client_name: 'PII_SENTINEL' })).rejects.toThrow('INVALID_REQUEST');
    expect(d.repository.inspectKey).not.toHaveBeenCalled();
    const replay = { status: 'CREATE_REPLAY' as const, tenantId: randomUUID() };
    d.repository.inspectKey.mockResolvedValue(replay);
    expect(await d.useCase.execute(d.key, complete)).toEqual(replay);
    expect(d.verifier.verify).not.toHaveBeenCalled(); expect(d.repository.create).not.toHaveBeenCalled();
  });
  it('does not accept verifier UNKNOWN, mismatch, unavailability or raw errors', async () => {
    const d = make();
    d.verifier.verify.mockResolvedValueOnce({ status: 'UNKNOWN' });
    await expect(d.useCase.execute(d.key, complete)).rejects.toThrow('RESOURCE_NOT_VERIFIED');
    d.verifier.verify.mockResolvedValueOnce({ status: 'VERIFIED_FOR_ASSIGNMENT', resource: { kind: 'VOICE', id: 'other', profile: 'local' } });
    await expect(d.useCase.execute(d.key, complete)).rejects.toThrow('RESOURCE_NOT_VERIFIED');
    d.verifier.verify.mockResolvedValueOnce({ status: 'UNAVAILABLE' });
    await expect(d.useCase.execute(d.key, complete)).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
    d.verifier.verify.mockRejectedValueOnce(new Error('PII_SENTINEL'));
    await expect(d.useCase.execute(d.key, complete)).rejects.toThrow(/^DEPENDENCY_UNAVAILABLE$/);
    d.verifier.verify.mockImplementationOnce(async () => ({ status: 'VERIFIED_FOR_ASSIGNMENT',
      get resource(): never { throw new Error('PII_SENTINEL bad adapter'); } }));
    await expect(d.useCase.execute(d.key, complete)).rejects.toThrow(/^DEPENDENCY_UNAVAILABLE$/);
    expect(d.repository.create).not.toHaveBeenCalled();
  });
  it('snapshots body and verifier candidate identities before waiting', async () => {
    const d = make(); const body = { ...complete };
    d.verifier.verify.mockImplementation(async (candidate) => {
      body.agent_ref = 'mutated'; const original = { ...candidate }; Object.assign(candidate, { id: 'mutated' });
      return { status: 'VERIFIED_FOR_ASSIGNMENT', resource: original };
    });
    await d.useCase.execute(d.key, body);
    expect(d.repository.create.mock.calls[0]?.[1]).toMatchObject({ agentRef: 'fixture-agent' });
  });
  it('rejects invalid pilot/pause DTOs before repository calls', () => {
    const repository = { activate: vi.fn(), setPaused: vi.fn() }; const useCase = new ManagePilot(repository);
    expect(() => useCase.activate(randomUUID(), { expected_config_version: 'bogus' })).toThrow(/^INVALID_REQUEST$/);
    expect(() => useCase.activate('other', { expected_config_version: '0' })).toThrow('INVALID_REQUEST');
    expect(() => useCase.setPaused(randomUUID(), { expected_config_version: '0', paused: 'false' })).toThrow('INVALID_REQUEST');
    expect(() => useCase.activate(randomUUID(), { expected_config_version: '0', minutes: 40 })).toThrow('INVALID_REQUEST');
    expect(repository.activate).not.toHaveBeenCalled(); expect(repository.setPaused).not.toHaveBeenCalled();
  });
});

describe('D-076 Warsaw calendar pilot expiry (not appointment disambiguation)', () => {
  it.each([
    ['2027-03-14T02:30:00+01:00', '2027-03-28T03:30:00+02:00'],
    ['2027-10-17T02:30:00+02:00', '2027-10-31T02:30:00+01:00'],
    ['2027-03-20T12:15:30.123+01:00', '2027-04-03T12:15:30.123+02:00'],
    ['2027-10-20T12:15:30.123+02:00', '2027-11-03T12:15:30.123+01:00'],
    ['2027-12-25T00:00:00+01:00', '2028-01-08T00:00:00+01:00'],
    ['2028-02-20T11:00:00+01:00', '2028-03-05T11:00:00+01:00'],
  ])('uses local calendar days from %s', (start, end) => {
    const instant = new Date(start); const before = instant.getTime();
    expect(new WarsawPilotCalendar().endAfter14Days(instant)).toEqual(new Date(end));
    expect(instant.getTime()).toBe(before);
  });
  it('fails closed on invalid dates/range overflow', () => {
    expect(() => new WarsawPilotCalendar().endAfter14Days(new Date(NaN))).toThrow(/^PILOT_CALENDAR_UNAVAILABLE$/);
    expect(() => new WarsawPilotCalendar().endAfter14Days(new Date('9999-12-30T00:00:00Z'))).toThrow('PILOT_CALENDAR_UNAVAILABLE');
  });
});
