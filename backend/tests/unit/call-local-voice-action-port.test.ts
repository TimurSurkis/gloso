import { expect, it, vi } from 'vitest';
import { createCallLocalVoiceActionPort, type CallLocalVoiceContext } from '../../src/infrastructure/call-local-voice-action-port.js';
import { TwilioContactInput } from '../../src/infrastructure/twilio-contact-input.js';

const booking = { client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
  problem_description: 'Świeci się kontrolka oleju.' } as const;
const relay = { ...booking, preferred_time: { kind: 'ANY' as const }, intent: 'NEW_REQUEST' as const };
const availability = { service_id: null, range_start: '2030-01-01T10:00:00+01:00',
  range_end: '2030-01-02T10:00:00+01:00', limit: 5 } as const;

function fixture(input: { availability?: () => Promise<unknown>; book?: () => Promise<unknown>; relay?: () => Promise<unknown> } = {}) {
  let claimed = false;
  const controller = new AbortController();
  const context: CallLocalVoiceContext = Object.freeze({ accountSid: 'AC' + '1'.repeat(32),
    callSid: 'CA' + '2'.repeat(32), streamSid: 'MZ' + '3'.repeat(32), tenantId: 'trusted-tenant',
    callId: 'trusted-call', signal: controller.signal, claimExternalAction: () => {
      if (claimed) return false;
      claimed = true;
      return true;
    } });
  const contact = new TwilioContactInput({ call: context, streamSid: context.streamSid,
    from: '+12025550190', allowedCountries: null });
  contact.confirmCallerId();
  const availabilityHandler = vi.fn(input.availability ?? (async () => ({ status: 200, body: { status: 'SLOTS_AVAILABLE',
    slots: [{ slot_id: 'signed-slot-token', start_at: '2030-01-01T10:00:00.000Z',
      end_at: '2030-01-01T11:00:00.000Z' }], truncated: false, next_range_start: null } })));
  const book = vi.fn(input.book ?? (async () => ({ status: 200, body: { status: 'BOOKED' } })));
  const send = vi.fn(input.relay ?? (async () => ({ status: 200,
    body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } })));
  const port = createCallLocalVoiceActionPort({ context, submitContact: contact.submit.bind(contact),
    useCases: { availability: availabilityHandler as never, book: book as never, relay: send as never } });
  return { context, controller, port, availabilityHandler, book, send };
}

it('keeps availability read-only and dispatches with trusted identity/contact after rejecting spoof fields', async () => {
  const f = fixture();
  const result = await f.port.availability(availability);
  expect(result).toMatchObject({ status: 'SLOTS_AVAILABLE', slots: [{ startAt: '2030-01-01T10:00:00.000Z' }] });
  expect(f.port.attemptBudget).toBe(1);
  expect(f.availabilityHandler).toHaveBeenCalledExactlyOnceWith(
    { tenantId: 'trusted-tenant', callId: 'trusted-call', binding: f.context.callSid }, availability);
  const slotRef = result.status === 'SLOTS_AVAILABLE' ? result.slots[0]!.slotRef : '';
  const forged = { ...booking, slotRef, tenant_id: 'attacker-tenant', call_id: 'attacker-call',
    contact_phone: '+19995550123' };
  await expect(f.port.book(forged as never)).resolves.toEqual({ status: 'INVALID_PAYLOAD' });
  expect(f.book).not.toHaveBeenCalled();
  await expect(f.port.book({ ...booking, slotRef })).resolves.toEqual({ status: 'COMPLETED', action: 'BOOKING', result: 'BOOKED' });
  expect(f.book).toHaveBeenCalledExactlyOnceWith({ tenantId: 'trusted-tenant', callId: 'trusted-call', binding: f.context.callSid },
    { ...booking, slot_id: 'signed-slot-token', contact_phone: '+12025550190' });
  await expect(f.port.book({ ...booking, slotRef })).resolves.toEqual({ status: 'INVALID_SLOT_REF' });
});

it('rejects unknown and foreign slotRefs without consuming the external-action claim', async () => {
  const first = fixture();
  const second = fixture();
  const offered = await first.port.availability(availability);
  const slotRef = offered.status === 'SLOTS_AVAILABLE' ? offered.slots[0]!.slotRef : '';
  await expect(second.port.book({ ...booking, slotRef })).resolves.toEqual({ status: 'INVALID_SLOT_REF' });
  await expect(second.port.book({ ...booking, slotRef: 'not-offered' })).resolves.toEqual({ status: 'INVALID_SLOT_REF' });
  expect(second.book).not.toHaveBeenCalled();
  await expect(second.port.relay(relay)).resolves.toEqual({ status: 'COMPLETED', action: 'RELAY',
    result: 'RELAY_ACCEPTED_BY_PROVIDER' });
  expect(second.send).toHaveBeenCalledOnce();
});

it('stores relay proof server-side, maps UNKNOWN safely, and never retries a mutating action', async () => {
  const f = fixture({ availability: async () => ({ status: 200, body: {
    status: 'RELAY_REQUIRED', reason: 'NO_SLOTS', relay_token: 'signed-relay-proof',
  } }), relay: async () => ({ status: 200, body: { status: 'PENDING_VERIFICATION' } }) });
  await expect(f.port.availability(availability)).resolves.toEqual({ status: 'RELAY_REQUIRED', reason: 'NO_SLOTS' });
  await expect(f.port.relay(relay)).resolves.toEqual({ status: 'UNKNOWN', action: 'RELAY' });
  expect(f.send).toHaveBeenCalledExactlyOnceWith({ tenantId: 'trusted-tenant', callId: 'trusted-call',
    binding: f.context.callSid }, { ...relay, relay_token: 'signed-relay-proof', contact_phone: '+12025550190' });
  await expect(f.port.relay(relay)).resolves.toEqual({ status: 'ATTEMPT_ALREADY_USED' });
  expect(f.send).toHaveBeenCalledOnce();
});

it('allows model fallback Relay only after server-side domain grounds and clears private state on close', async () => {
  const f = fixture();
  await expect(f.port.fallbackRelay(relay)).resolves.toEqual({ status: 'RELAY_NOT_ALLOWED' });
  await f.port.availability(availability);
  await expect(f.port.fallbackRelay(relay)).resolves.toEqual({ status: 'RELAY_NOT_ALLOWED' });
  const proofPort = fixture({ availability: async () => ({ status: 200, body: {
    status: 'RELAY_REQUIRED', reason: 'NO_SLOTS', relay_token: 'signed-relay-proof',
  } }) });
  await proofPort.port.availability(availability);
  await expect(proofPort.port.fallbackRelay({ ...relay, intent: 'RESCHEDULE_REQUEST' }))
    .resolves.toEqual({ status: 'RELAY_NOT_ALLOWED' });
  await expect(proofPort.port.fallbackRelay(relay)).resolves.toMatchObject({ status: 'COMPLETED' });
  proofPort.port.close();
  await expect(proofPort.port.fallbackRelay(relay)).resolves.toEqual({ status: 'CALL_CLOSED' });
});

it('hides thrown provider details and does not dispatch after the trusted call signal aborts', async () => {
  const f = fixture({ relay: async () => { throw new Error('caller PII; raw stderr; secret'); } });
  const result = await f.port.relay(relay);
  expect(result).toEqual({ status: 'UNKNOWN', action: 'RELAY' });
  expect(JSON.stringify(result)).not.toMatch(/PII|stderr|secret/);
  await expect(f.port.book({ ...booking, slotRef: 'missing' })).resolves.toEqual({ status: 'INVALID_SLOT_REF' });
  const closed = fixture();
  closed.controller.abort();
  await expect(closed.port.relay(relay)).resolves.toEqual({ status: 'CALL_CLOSED' });
  expect(closed.send).not.toHaveBeenCalled();
});
