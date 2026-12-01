import { describe, expect, it } from 'vitest';
import { ToolRequestInvalid, parseBookingRequest, parseRelayRequest, scanMissing } from '../../src/modules/calls/domain/tool-request.js';
import { contactCountryAllowed, normalizeContactPhone } from '../../src/modules/calls/application/tool-phone.js';

const vehicle = { make: 'Fiat', model: 'Panda' };
const common = { client_name: 'Jan', contact_phone: '+48500111222', vehicle, problem_description: 'brake' };

describe('D-078 missing scan (no values, schema order, missing-before-format)', () => {
  it('returns all missing booking fields in enum order', () => {
    expect(scanMissing('bookings', {})).toEqual(
      ['client_name', 'contact_phone', 'vehicle.make', 'vehicle.model', 'problem_description', 'slot_id']);
  });
  it('treats null/empty/whitespace-only as missing; vehicle null lists both', () => {
    expect(scanMissing('bookings', { ...common, slot_id: '', vehicle: null, client_name: '   ' }))
      .toEqual(['client_name', 'vehicle.make', 'vehicle.model', 'slot_id']);
  });
  it('non-null wrong-typed vehicle is NOT missing', () => {
    expect(scanMissing('bookings', { ...common, slot_id: 'x', vehicle: 5 })).toEqual([]);
  });
  it('relay: missing preferred_time not replaced by ANY; REQUEST without text => preferred_time.text', () => {
    expect(scanMissing('relay', { ...common })).toEqual(['preferred_time']);
    expect(scanMissing('relay', { ...common, preferred_time: { kind: 'REQUEST', text: '  ' } })).toEqual(['preferred_time.text']);
    expect(scanMissing('relay', { ...common, preferred_time: { kind: 'ANY' } })).toEqual([]);
    // unknown kind => invalid later, not missing
    expect(scanMissing('relay', { ...common, preferred_time: { kind: 'NOPE' } })).toEqual([]);
  });
  it('missing intent is NOT in missing list', () => {
    expect(scanMissing('relay', { ...common, preferred_time: { kind: 'ANY' } })).not.toContain('intent');
  });
});

describe('phone normalization (D-019, no Caller-ID substitution)', () => {
  it('accepts international E.164 and 9-digit national => +48', () => {
    expect(normalizeContactPhone('+48500111222')).toBe('+48500111222');
    expect(normalizeContactPhone('500111222')).toBe('+48500111222');
    expect(normalizeContactPhone('+4915112345678')).toBe('+4915112345678');
  });
  it('rejects empty/invalid', () => {
    expect(() => normalizeContactPhone(' ')).toThrow(ToolRequestInvalid);
    expect(() => normalizeContactPhone('not-a-phone')).toThrow(ToolRequestInvalid);
  });
  it('country allowlist', () => {
    expect(contactCountryAllowed('+48500111222', null)).toBe(true);
    expect(contactCountryAllowed('+48500111222', ['PL'])).toBe(true);
    expect(contactCountryAllowed('+48500111222', ['DE'])).toBe(false);
  });
});

describe('strict schema phase (after complete request)', () => {
  it('booking unknown keys rejected; intent unknown rejected', () => {
    const slot = 'x'.repeat(10);
    expect(() => parseBookingRequest({ ...common, slot_id: slot, tenant_id: 'evil' })).toThrow(ToolRequestInvalid);
    expect(() => parseBookingRequest({ ...common, slot_id: slot, call_id: 'evil' })).toThrow(ToolRequestInvalid);
    expect(() => parseRelayRequest({ ...common, preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST', evil: 1 })).toThrow(ToolRequestInvalid);
    expect(() => parseRelayRequest({ ...common, preferred_time: { kind: 'ANY' }, intent: 'SYNTHETIC' })).toThrow(ToolRequestInvalid);
  });
  it('parses valid relay intents; relay_token optional', () => {
    const r = parseRelayRequest({ ...common, preferred_time: { kind: 'REQUEST', text: 'morning' }, intent: 'RESCHEDULE_REQUEST' });
    expect(r.intent).toBe('RESCHEDULE_REQUEST'); expect(r.preferredTime).toEqual({ kind: 'REQUEST', text: 'morning' });
    expect(r.relayToken).toBeNull();
  });
  it('never echoes personal values in errors', () => {
    try { parseBookingRequest({ ...common, slot_id: 'x'.repeat(10), problem_description: 'x'.repeat(900) }); expect.unreachable(); }
    catch (e) { expect((e as ToolRequestInvalid).message).not.toContain('xxx'); expect((e as ToolRequestInvalid).field).toBe('problem_description'); }
  });
});
