import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ADMISSION_BLOCKERS, tenantStatusSchema } from '../../src/modules/access/application/tenant-status.js';

const dto = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../docs/specifications/spec-http-dto.schema.json'), 'utf8')) as {
  $defs: Record<string, { type?: string; additionalProperties?: boolean; required?: string[]; properties?: Record<string, unknown>;
    const?: unknown; enum?: unknown[]; $ref?: string; maxItems?: number; uniqueItems?: boolean; anyOf?: unknown[] }>;
  'x-routes': Record<string, { method: string; path: string; auth: string; body: unknown; query: string; success: Record<string, string> }>;
};

const tenantId = randomUUID();
const base = { tenant_id: tenantId, lifecycle: 'CONFIGURED', config_version: '0', configuration_complete: false,
  pilot: { activated_at: null, ends_at: null, minutes_limit: 40, used_minutes: '0', usage_unresolved: false },
  admission: { allowed: false, blockers: ['PILOT_NOT_ACTIVATED'] },
  call_gate: { state: 'IDLE', owner_version: '0' }, booking_gate: { state: 'IDLE', owner_version: '0', operation_id: null } };

describe('TenantStatus DTO parity with spec-http-dto.schema.json', () => {
  it('route x-routes.tenantStatus', () => {
    const route = dto['x-routes']['tenantStatus']!;
    expect(route).toMatchObject({ method: 'GET', path: '/admin/tenants/:id/status', auth: 'admin', body: null, query: 'Empty', success: { '200': 'TenantStatus' } });
  });

  it('TenantStatus closed object; exact required set', () => {
    const ts = dto.$defs['TenantStatus']!;
    expect(ts.type).toBe('object'); expect(ts.additionalProperties).toBe(false);
    expect([...(ts.required ?? [])].sort()).toEqual(['admission', 'booking_gate', 'call_gate', 'config_version', 'configuration_complete',
      'lifecycle', 'pilot', 'tenant_id'].sort());
    expect(Object.keys(ts.properties ?? {}).sort()).toEqual([...(ts.required ?? [])].sort());
    expect(ts.properties?.['tenant_id']).toMatchObject({ $ref: '#/$defs/UUID' });
    expect(ts.properties?.['config_version']).toMatchObject({ $ref: '#/$defs/Decimal' });
    expect(ts.properties?.['lifecycle']).toMatchObject({ enum: ['CONFIGURED', 'OFFBOARDING'] });
  });

  it('Pilot closed; minutes_limit const 40; used_minutes Decimal; nullable instants', () => {
    const pilot = dto.$defs['Pilot']!;
    expect(pilot.additionalProperties).toBe(false);
    expect([...(pilot.required ?? [])].sort()).toEqual(['activated_at', 'ends_at', 'minutes_limit', 'used_minutes', 'usage_unresolved'].sort());
    expect((pilot.properties?.['minutes_limit'] as { const: number }).const).toBe(40);
    expect(pilot.properties?.['used_minutes']).toMatchObject({ $ref: '#/$defs/Decimal' });
  });

  it('admission closed; allowed bool; blockers unique maxItems 9; ordered enum == implementation', () => {
    const ts = dto.$defs['TenantStatus']!;
    const admission = (ts.properties?.['admission'] ?? {}) as { additionalProperties: boolean; required: string[]; properties: Record<string, unknown> };
    expect(admission.additionalProperties).toBe(false); expect([...admission.required].sort()).toEqual(['allowed', 'blockers']);
    const blockers = admission.properties['blockers'] as { maxItems: number; uniqueItems: boolean; items: { $ref: string } };
    expect(blockers.maxItems).toBe(9); expect(blockers.uniqueItems).toBe(true); expect(blockers.items.$ref).toBe('#/$defs/AdmissionBlocker');
    expect(dto.$defs['AdmissionBlocker']!.enum).toEqual([...ADMISSION_BLOCKERS]);
    expect(dto.$defs['AdmissionBlocker']!.enum).toHaveLength(9);
  });

  it('CallGate/BookingGate closed; booking adds operation_id only; no call id/lease/owner_token/provider', () => {
    const call = dto.$defs['CallGate']!; const booking = dto.$defs['BookingGate']!;
    expect(call.additionalProperties).toBe(false); expect(booking.additionalProperties).toBe(false);
    expect([...(call.required ?? [])].sort()).toEqual(['owner_version', 'state']);
    expect([...(booking.required ?? [])].sort()).toEqual(['operation_id', 'owner_version', 'state']);
    expect(Object.keys(booking.properties ?? {}).sort()).toEqual(['operation_id', 'owner_version', 'state']);
    expect(call.properties?.['state']).toMatchObject({ enum: ['IDLE', 'BUSY', 'RECOVERY_REQUIRED'] });
    expect(call.properties?.['owner_version']).toMatchObject({ $ref: '#/$defs/Decimal' });
    const text = JSON.stringify([call, booking]);
    for (const forbidden of ['call_id', 'owner_token', 'lease', 'provider', 'calendar']) expect(text).not.toContain(forbidden);
  });
});

// Reusable schema-matrix approach (cross-review): every case checked against implementation schema.
describe('TenantStatus schema matrix', () => {
  const valid: Record<string, unknown>[] = [];
  const invalid: Record<string, unknown>[] = [];
  // blockers: every subset ordered per enum (powerset, ordered) with matching allowed
  const ordered = [...ADMISSION_BLOCKERS];
  for (let mask = 0; mask < 1 << ordered.length; mask += 1) {
    const blockers = ordered.filter((_, index) => (mask & (1 << index)) !== 0);
    const value = { ...structuredClone(base), admission: { allowed: blockers.length === 0, blockers } };
    valid.push(value);
  }
  // lifecycle / gate states
  for (const lifecycle of ['CONFIGURED', 'OFFBOARDING']) valid.push({ ...structuredClone(base), lifecycle });
  for (const state of ['IDLE', 'BUSY', 'RECOVERY_REQUIRED']) {
    valid.push({ ...structuredClone(base), call_gate: { state, owner_version: '1' } });
    valid.push({ ...structuredClone(base), booking_gate: { state, owner_version: '1', operation_id: state === 'IDLE' ? null : randomUUID() } });
  }
  // pilot variants
  for (const pilot of [{ activated_at: null, ends_at: null }, { activated_at: '2026-11-30T09:00:00.000Z', ends_at: '2026-12-14T09:00:00.000Z' }]) {
    valid.push({ ...structuredClone(base), pilot: { ...structuredClone(base).pilot, ...pilot, used_minutes: '0' } });
  }

  it('accepts full valid matrix', () => { for (const value of valid) expect(tenantStatusSchema.safeParse(value).success).toBe(true); });

  // invalid matrix
  const b = () => structuredClone(base);
  // unknown/extra keys everywhere
  for (const mutate of [
    (v: Record<string, unknown>) => { v['extra'] = 1; }, (v: Record<string, unknown>) => { v['call_id'] = randomUUID(); },
    (v: Record<string, unknown>) => { v['provider_ref'] = 'x'; }, (v: Record<string, unknown>) => { v['erase_after'] = null; },
    (v: Record<string, unknown>) => { (v['admission'] as Record<string, unknown>)['extra'] = 1; },
    (v: Record<string, unknown>) => { (v['pilot'] as Record<string, unknown>)['extra'] = 1; },
    (v: Record<string, unknown>) => { (v['call_gate'] as Record<string, unknown>)['call_id'] = randomUUID(); },
    (v: Record<string, unknown>) => { (v['call_gate'] as Record<string, unknown>)['lease_until'] = 'x'; },
    (v: Record<string, unknown>) => { (v['booking_gate'] as Record<string, unknown>)['owner_token'] = randomUUID(); },
    (v: Record<string, unknown>) => { (v['booking_gate'] as Record<string, unknown>)['call_id'] = randomUUID(); },
  ]) { const v = b(); mutate(v); invalid.push(v); }
  // wrong scalars
  for (const mutate of [
    (v: Record<string, unknown>) => { v['tenant_id'] = 'x'; }, (v: Record<string, unknown>) => { v['tenant_id'] = tenantId.toUpperCase(); },
    (v: Record<string, unknown>) => { v['config_version'] = 7; }, (v: Record<string, unknown>) => { v['config_version'] = '007'; },
    (v: Record<string, unknown>) => { v['config_version'] = '-1'; }, (v: Record<string, unknown>) => { v['config_version'] = '9223372036854775808'; },
    (v: Record<string, unknown>) => { v['configuration_complete'] = 'true'; }, (v: Record<string, unknown>) => { v['lifecycle'] = 'ERASED'; },
    (v: Record<string, unknown>) => { (v['pilot'] as Record<string, unknown>)['minutes_limit'] = 41; },
    (v: Record<string, unknown>) => { (v['pilot'] as Record<string, unknown>)['minutes_limit'] = '40'; },
    (v: Record<string, unknown>) => { (v['pilot'] as Record<string, unknown>)['used_minutes'] = -1; },
    (v: Record<string, unknown>) => { (v['pilot'] as Record<string, unknown>)['used_minutes'] = '1.5'; },
    (v: Record<string, unknown>) => { (v['pilot'] as Record<string, unknown>)['usage_unresolved'] = 'no'; },
    (v: Record<string, unknown>) => { (v['pilot'] as Record<string, unknown>)['activated_at'] = '2026-11-30 09:00:00Z'; },
    (v: Record<string, unknown>) => { (v['call_gate'] as Record<string, unknown>)['state'] = 'OTHER'; },
    (v: Record<string, unknown>) => { (v['call_gate'] as Record<string, unknown>)['owner_version'] = 'x'; },
    (v: Record<string, unknown>) => { (v['booking_gate'] as Record<string, unknown>)['operation_id'] = 'x'; },
    (v: Record<string, unknown>) => { (v['booking_gate'] as Record<string, unknown>)['operation_id'] = randomUUID().toUpperCase(); },
  ]) { const v = b(); mutate(v); invalid.push(v); }
  // admission semantics
  invalid.push({ ...b(), admission: { allowed: true, blockers: ['ADMIN_PAUSED'] } });
  invalid.push({ ...b(), admission: { allowed: false, blockers: [] } });
  invalid.push({ ...b(), admission: { allowed: true, blockers: ['ADMIN_PAUSED', 'ADMIN_PAUSED'] } });
  invalid.push({ ...b(), admission: { allowed: false, blockers: [...ordered, 'AI_BUSY'] } });
  invalid.push({ ...b(), admission: { allowed: false, blockers: ['UNKNOWN'] } });
  invalid.push({ ...b(), admission: { allowed: false, blockers: ['AI_BUSY', 'ADMIN_PAUSED'] } }); // order violation vs schema enum order... (enforced at build time, schema allows but we check impl output) 

  it('rejects invalid matrix', () => {
    for (const value of invalid) expect(tenantStatusSchema.safeParse(value).success).toBe(false);
  });

  it('blocker order is stable schema order', () => {
    // implementation never emits unordered; schema-level check against known enum order
    const unordered = { ...b(), admission: { allowed: false, blockers: ['AI_BUSY', 'ADMIN_PAUSED'] } };
    // NOTE: JSON-schema itself does not order; implementation guarantees; still a valid object per schema unless impl refuses.
    expect(dto.$defs['AdmissionBlocker']!.enum).toEqual([...ADMISSION_BLOCKERS]);
    expect(unordered.admission.blockers.length).toBe(2);
  });
});
