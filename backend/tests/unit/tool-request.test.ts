import { describe, expect, it } from 'vitest';
import { ToolRequestInvalid, parseAvailabilityRequest, parseBookingRequest, parseRelayRequest, scanMissing }
  from '../../src/modules/calls/domain/tool-request.js';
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
    expect(() => normalizeContactPhone('Call +48500111222')).toThrow(ToolRequestInvalid);
    expect(() => normalizeContactPhone('+48500111222 ext. 1')).toThrow(ToolRequestInvalid);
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
  it('counts valid Unicode code points and rejects controls in request fields', () => {
    const name = '😀'.repeat(80);
    expect(parseBookingRequest({ ...common, slot_id: 'test', client_name: name }).clientName).toBe(name);
    expect(() => parseBookingRequest({ ...common, slot_id: 'test', client_name: `${name}a` })).toThrow('TOO_LONG');
    expect(() => parseBookingRequest({ ...common, slot_id: 'test', problem_description: 'before\nafter' }))
      .toThrow('INVALID_FORMAT');
    expect(() => parseBookingRequest({ ...common, slot_id: 'test', client_name: 'name\uD800' }))
      .toThrow('INVALID_FORMAT');
  });
  it('never echoes personal values in errors', () => {
    try { parseBookingRequest({ ...common, slot_id: 'x'.repeat(10), problem_description: 'x'.repeat(900) }); expect.unreachable(); }
    catch (e) { expect((e as ToolRequestInvalid).message).not.toContain('xxx'); expect((e as ToolRequestInvalid).field).toBe('problem_description'); }
  });
});

describe('availability request (R-05 §4)', () => {
  const range = { range_start: '2026-12-02T09:00:00Z', range_end: '2026-12-02T12:00:00Z' };
  it('accepts null service and defaults limit to 5', () => {
    const parsed = parseAvailabilityRequest({ service_id: null, ...range });
    expect(parsed.serviceId).toBeNull();
    expect(parsed.limit).toBe(5);
    expect(parsed.rangeStart.toISOString()).toBe('2026-12-02T09:00:00.000Z');
  });
  it('accepts an explicit offset and 1..20 limit', () => {
    const parsed = parseAvailabilityRequest({ service_id: crypto.randomUUID(),
      range_start: '2026-12-02T10:00:00+01:00', range_end: '2026-12-02T12:00:00+01:00', limit: 20 });
    expect(parsed.rangeStart.toISOString()).toBe('2026-12-02T09:00:00.000Z');
    expect(parsed.limit).toBe(20);
  });
  it('requires service_id/range, rejects unknown keys and bad instants', () => {
    expect(() => parseAvailabilityRequest({ ...range })).toThrow(ToolRequestInvalid);
    expect(() => parseAvailabilityRequest({ service_id: null, range_start: range.range_start })).toThrow(ToolRequestInvalid);
    expect(() => parseAvailabilityRequest({ service_id: null, ...range, tenant_id: 'x' })).toThrow(ToolRequestInvalid);
    expect(() => parseAvailabilityRequest({ service_id: null,
      range_start: '2026-12-02T09:00:00', range_end: range.range_end })).toThrow(ToolRequestInvalid); // no offset
    expect(() => parseAvailabilityRequest({ service_id: null,
      range_start: '2026-12-02T09:00:00-00:00', range_end: range.range_end })).toThrow(ToolRequestInvalid);
    expect(() => parseAvailabilityRequest({ service_id: null,
      range_start: '2026-02-30T09:00:00Z', range_end: range.range_end })).toThrow(ToolRequestInvalid);
  });
  it('rejects end<=start, >367d and limit out of range', () => {
    expect(() => parseAvailabilityRequest({ service_id: null, range_start: range.range_end, range_end: range.range_start }))
      .toThrow(ToolRequestInvalid);
    expect(() => parseAvailabilityRequest({ service_id: null,
      range_start: '2026-01-01T00:00:00Z', range_end: '2027-01-03T00:00:01Z' })).toThrow(ToolRequestInvalid);
    expect(() => parseAvailabilityRequest({ service_id: null, ...range, limit: 0 })).toThrow(ToolRequestInvalid);
    expect(() => parseAvailabilityRequest({ service_id: null, ...range, limit: 21 })).toThrow(ToolRequestInvalid);
  });
});
