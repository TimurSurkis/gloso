import { describe, expect, it } from 'vitest';
import { AdminRateLimits, strictJson } from '../../src/http/admin-transport.js';
import { LocalFixtureAssignmentVerifier, readLocalAdminFixtures } from '../../src/infrastructure/local-admin.js';
import { testConfig } from '../helpers/config.js';

const bytes = (s: string) => Buffer.from(s);
describe('strict JSON without source/error reflection', () => {
  it.each([
    '', '{}{}', '{"x":1,"x":2}', '{"a":{"x":1,"\\u0078":2}}', '{"x":[{"a":1,"a":2}]}',
    '{"x":"\\ud800"}', '{"\\udfff":1}', '{"x":"unterminated}', '{"x":NaN}', '{"x":Infinity}',
    '{"x":01}', '{"x":+1}', '{"x":.1}', '{"x":1.}', '{"x":truefalse}', '{"x":undefined}',
    '{"x":1,}', '{"x":[1,]}', '{"x":"raw\nnewline"}', '\ufeff{}', '[]', 'null', '1', 'true', '"text"',
  ])('rejects invalid/duplicate/non-object JSON %#', (input) => {
    expect(() => strictJson(bytes(input))).toThrow(/^INVALID_REQUEST$/);
  });
  it('accepts legal strings/escapes/numbers and repeated keys in separate objects', () => {
    const input = { text: '🚗\\\"\n', array: [{ x: 1.23e-5 }, { x: -1 }], flag: true, none: null };
    expect(strictJson(bytes(JSON.stringify(input)))).toEqual(input);
    expect(strictJson(bytes('{"__proto__":{"safe":true}}'))).toHaveProperty('__proto__');
    expect({}).not.toHaveProperty('safe');
  });
  it('limits container nesting to 12 and rejects malformed UTF-8 rather than replacement decoding', () => {
    const nested = (n: number) => '{"x":'.repeat(n) + '1' + '}'.repeat(n);
    expect(strictJson(bytes(nested(12)))).toBeTypeOf('object');
    expect(() => strictJson(bytes(nested(13)))).toThrow('INVALID_REQUEST');
    expect(() => strictJson(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]))).toThrow('INVALID_REQUEST');
  });
});

describe('bounded per-process Admin/unauthenticated limits', () => {
  it('uses one Admin identity with fixed window, retry-after and no extension by rejection', () => {
    let now = 0; const limit = new AdminRateLimits(() => now);
    for (let i = 0; i < 60; i += 1) expect(limit.take(true, `ignored-${i}`)).toBeNull();
    expect(limit.take(true, 'other')).toBe(60); now = 59_999; expect(limit.take(true, 'other')).toBe(1);
    now = 60_000; expect(limit.take(true, 'other')).toBeNull();
  });
  it('isolates verified IP buckets, cleans expiry and fails closed at the map cap', () => {
    let now = 0; const limit = new AdminRateLimits(() => now);
    for (let i = 0; i < 30; i += 1) expect(limit.take(false, 'ip-0')).toBeNull();
    expect(limit.take(false, 'ip-0')).toBe(60);
    for (let i = 1; i < 1024; i += 1) expect(limit.take(false, `ip-${i}`)).toBeNull();
    expect(limit.take(false, 'over-cap')).toBe(60);
    now = 60_000; expect(limit.take(false, 'over-cap')).toBeNull();
  });
});

describe('explicit, synthetic LOCAL fixture assignment only', () => {
  const input = { profiles: { voice: ['mock'], agent: ['mock'], calendar: ['mock'], sms: ['mock'] },
    resources: [{ kind: 'VOICE', id: '+15005550006', profile: 'mock', result: 'VERIFIED_FOR_ASSIGNMENT' }] };
  it('is absent by default, requires prepared DB/key configuration and rejects production', () => {
    expect(readLocalAdminFixtures({}, testConfig(), false)).toBeUndefined();
    expect(() => readLocalAdminFixtures({ LOCAL_ADMIN_API: 'enabled' }, testConfig(), false)).toThrow('CONFIGURATION_INVALID');
    expect(() => readLocalAdminFixtures({ LOCAL_ADMIN_FIXTURES_JSON: '{}' }, testConfig(), true)).toThrow('CONFIGURATION_INVALID');
    expect(() => readLocalAdminFixtures({ LOCAL_ADMIN_API: 'enabled' }, { ...testConfig(), environment: 'production' }, true)).toThrow('PRODUCTION_NOT_SUPPORTED');
  });
  it('snapshots fixture verdicts; unlisted/wrong-profile candidates are UNKNOWN, never automatic success', async () => {
    const config = testConfig(); const fixtures = readLocalAdminFixtures({ LOCAL_ADMIN_API: 'enabled', LOCAL_ADMIN_FIXTURES_JSON: JSON.stringify(input) }, config, true)!;
    const verifier = new LocalFixtureAssignmentVerifier(config, fixtures);
    fixtures.resources[0]!.result = 'UNKNOWN';
    const candidate = { kind: 'VOICE' as const, id: '+15005550006', profile: 'mock' };
    expect(await verifier.verify(candidate)).toEqual({ status: 'VERIFIED_FOR_ASSIGNMENT', resource: candidate });
    expect(await verifier.verify({ ...candidate, profile: 'other' })).toEqual({ status: 'UNKNOWN' });
    expect(await verifier.verify({ kind: 'AGENT', id: 'mock-agent-absent', profile: 'mock' })).toEqual({ status: 'UNKNOWN' });
  });
  it.each([
    { ...input, resources: [{ ...input.resources[0], id: '+48512345678' }] },
    { ...input, resources: [{ kind: 'AGENT', id: 'real-agent', profile: 'mock', result: 'VERIFIED_FOR_ASSIGNMENT' }] },
    { ...input, resources: [...input.resources, ...input.resources] },
    { ...input, profiles: { ...input.profiles, voice: ['live'] } },
    { ...input, credentials: 'PII_SENTINEL' },
  ])('rejects real-looking resources, unknown fields and ambiguous fixtures %#', (input) => {
    expect(() => readLocalAdminFixtures({ LOCAL_ADMIN_API: 'enabled', LOCAL_ADMIN_FIXTURES_JSON: JSON.stringify(input) }, testConfig(), true)).toThrow(/^CONFIGURATION_INVALID$/);
  });
});
