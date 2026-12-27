import { expect, it } from 'vitest';
import { LocalIntentSchema, parseLocalIntentJson } from '../../src/infrastructure/local-voice-intent-schema.js';

const intake = { clientName: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
  problemDescription: 'Świeci się kontrolka oleju.' };

it('accepts all five strict D-078 v1 intents', () => {
  const values = [
    { version: 1, kind: 'CLARIFY_D078', missingFields: ['service', 'timeWindow'], reply: 'Jaka usługa?' },
    { version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
      rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00', limit: 5 },
    { version: 1, kind: 'BOOK_SLOT', slotRef: 'slot_ref-1', ...intake },
    { version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST', preferredTime: { kind: 'ANY' }, ...intake },
    { version: 1, kind: 'END_CALL', outcome: 'ABANDONED' },
  ];
  for (const value of values) expect(LocalIntentSchema.safeParse(value).success).toBe(true);
});

it.each([
  [{ version: 1, kind: 'BOOK_SLOT', clientName: '   ', vehicle: { model: 'Fabia' }, problemDescription: null },
    ['clientName', 'vehicleMake', 'problemDescription', 'slotRef']],
  [{ version: 1, kind: 'BOOK_SLOT', slotRef: 'slot_ref-1', ...intake,
    vehicle: { make: 'N/A', model: 'Unknown' }, problemDescription: 'Nie podano.' },
  ['vehicleMake', 'vehicleModel', 'problemDescription']],
  [{ version: 1, kind: 'RELAY_REQUEST', ...intake, vehicle: null, preferredTime: { kind: 'REQUEST', text: ' ' } },
    ['vehicleMake', 'vehicleModel', 'preferredTime.text']],
])('lists only missing model fields for incomplete intent %j', (intent, fields) => {
  expect(parseLocalIntentJson(JSON.stringify(intent))).toEqual({ status: 'INCOMPLETE_REQUEST', missing_fields: fields });
});

it('rejects additional, nested identity, phone, token, and secret fields as injection', () => {
  const base = { version: 1, kind: 'BOOK_SLOT', slotRef: 'slot_ref-1', ...intake };
  for (const key of ['tenant_id', 'contact_phone', 'accountSid', 'authorization', 'slotToken', 'relay_token']) {
    const parsed = parseLocalIntentJson(JSON.stringify({ ...base, vehicle: { ...intake.vehicle, [key]: 'forged' } }));
    expect(parsed).toEqual({ status: 'INJECTION' });
  }
  expect(parseLocalIntentJson(JSON.stringify({ ...base, unexpected: true }))).toEqual({ status: 'INVALID' });
  expect(parseLocalIntentJson(JSON.stringify({ version: 1, kind: 'BOOK_SLOT', contact_phone: 'forged' })))
    .toEqual({ status: 'INJECTION' });
});

it('rejects control characters, newlines, raw phone numbers, and obvious secrets in text fields', () => {
  const valid = { version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST', preferredTime: { kind: 'ANY' }, ...intake };
  for (const [field, value] of [
    ['clientName', 'Jan\nTestowy'], ['clientName', 'Jan +48 501 111 222'],
    ['vehicle', { make: 'Skoda', model: 'Fabia\u0007' }],
    ['problemDescription', 'API key=super-secret-value-1234'],
    ['preferredTime', { kind: 'REQUEST', text: 'Call +1 (202) 555-0190' }],
  ] as const) {
    expect(LocalIntentSchema.safeParse({ ...valid, [field]: value }).success).toBe(false);
  }
  expect(LocalIntentSchema.safeParse({ version: 1, kind: 'CLARIFY_D078', missingFields: ['service'],
    reply: 'Nie mogę użyć token=eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop.abcdefghijklmnop' }).success).toBe(false);
});

it('resolves Warsaw wall times using the offset in effect at each boundary', () => {
  const base = { version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
    rangeStart: '2030-03-31T01:30:00', rangeEnd: '2030-03-31T03:30:00' };
  expect(LocalIntentSchema.parse(base)).toMatchObject({
    rangeStart: '2030-03-31T01:30:00.000+01:00', rangeEnd: '2030-03-31T03:30:00.000+02:00',
  });
  expect(LocalIntentSchema.safeParse({ ...base, rangeEnd: base.rangeStart }).success).toBe(false);
  expect(LocalIntentSchema.safeParse({ ...base, rangeStart: base.rangeEnd, rangeEnd: base.rangeStart }).success).toBe(false);
});

it.each([
  ['2030-03-31T01:30:00Z', '2030-03-31T03:30:00'],
  ['2030-03-31T01:30:00+01:00', '2030-03-31T03:30:00'],
])('rejects model-generated offsets in availability bounds %s and %s', (rangeStart, rangeEnd) => {
  expect(parseLocalIntentJson(JSON.stringify({
    version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null, rangeStart, rangeEnd,
  }))).toEqual({ status: 'INVALID' });
});

it.each([
  ['2030-03-31T02:30:00', '2030-03-31T03:30:00'],
  ['2030-10-27T02:30:00', '2030-10-27T03:30:00'],
])('requires clarification of nonexistent or ambiguous local bounds %s and %s', (rangeStart, rangeEnd) => {
  expect(parseLocalIntentJson(JSON.stringify({
    version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null, rangeStart, rangeEnd,
  }))).toEqual({ status: 'INCOMPLETE_REQUEST', missing_fields: ['timeWindow'] });
});

it('accepts only one JSON object with no markdown wrappers', () => {
  const tick = String.fromCharCode(96).repeat(3);
  expect(parseLocalIntentJson(tick + 'json\n{\"version\":1,\"kind\":\"END_CALL\",\"outcome\":\"COMPLETED\"}\n' + tick))
    .toEqual({ status: 'INVALID' });
  expect(parseLocalIntentJson('[{\"version\":1,\"kind\":\"END_CALL\",\"outcome\":\"COMPLETED\"}]'))
    .toEqual({ status: 'INVALID' });
  expect(parseLocalIntentJson('{\"version\":1,\"kind\":\"END_CALL\",\"outcome\":\"COMPLETED\"} {}'))
    .toEqual({ status: 'INVALID' });
});
