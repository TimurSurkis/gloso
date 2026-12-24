import { expect, it, vi } from 'vitest';
import { createCallLocalVoiceActionPort, type CallLocalVoiceContext } from '../../src/infrastructure/call-local-voice-action-port.js';
import { TwilioContactInput } from '../../src/infrastructure/twilio-contact-input.js';

const booking = { client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
  problem_description: 'Świeci się kontrolka oleju.', slot_id: 'signed-slot' } as const;
const relay = { client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
  problem_description: 'Świeci się kontrolka oleju.', preferred_time: { kind: 'ANY' as const },
  intent: 'NEW_REQUEST' as const, relay_token: null } as const;

function fixture(input: {
  book?: (call: { tenantId: string; callId: string; binding: string }, body: unknown) => Promise<unknown>;
  relay?: (call: { tenantId: string; callId: string; binding: string }, body: unknown) => Promise<unknown>;
} = {}) {
  let claimed = false;
  const controller = new AbortController();
  const context: CallLocalVoiceContext = Object.freeze({ accountSid: `AC${'1'.repeat(32)}`,
    callSid: `CA${'2'.repeat(32)}`, streamSid: `MZ${'3'.repeat(32)}`, tenantId: 'trusted-tenant',
    callId: 'trusted-call', signal: controller.signal, claimExternalAction: () => {
      if (claimed) return false;
      claimed = true;
      return true;
    } });
  const contact = new TwilioContactInput({ call: context, streamSid: context.streamSid,
    from: '+12025550190', allowedCountries: null });
  contact.confirmCallerId();
  const book = vi.fn(input.book ?? (async () => ({ status: 200, body: { status: 'BOOKED' } })));
  const send = vi.fn(input.relay ?? (async () => ({ status: 200,
    body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } })));
  const port = createCallLocalVoiceActionPort({ context, submitContact: contact.submit.bind(contact),
    useCases: { book: book as never, relay: send as never } });
  return { context, contact, controller, port, book, send };
}

it('rejects payload identity/contact spoofing and dispatches with trusted context and selected contact', async () => {
  const f = fixture();
  const forged = { ...booking, tenant_id: 'attacker-tenant', call_id: 'attacker-call',
    contact_phone: '+19995550123' };
  await expect(f.port.book(forged as never)).resolves.toEqual({ status: 'INVALID_PAYLOAD' });
  expect(f.book).not.toHaveBeenCalled();

  await expect(f.port.book(booking)).resolves.toEqual({ status: 'COMPLETED', action: 'BOOKING', result: 'BOOKED' });
  expect(f.book).toHaveBeenCalledExactlyOnceWith({ tenantId: 'trusted-tenant', callId: 'trusted-call', binding: f.context.callSid },
    { ...booking, contact_phone: '+12025550190' });
});

it('keeps attemptBudget at one and does not retry after an UNKNOWN domain result', async () => {
  const f = fixture({ book: async () => ({ status: 200, body: { status: 'PENDING_VERIFICATION' } }) });
  expect(f.port.attemptBudget).toBe(1);
  await expect(f.port.book(booking)).resolves.toEqual({ status: 'UNKNOWN', action: 'BOOKING' });
  await expect(f.port.relay(relay)).resolves.toEqual({ status: 'ATTEMPT_ALREADY_USED' });
  expect(f.book).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
});

it('treats ambiguous provider and HTTP outcomes as UNKNOWN', async () => {
  const f = fixture({ book: async () => ({ status: 503, body: { status: 'BOOKED' } }) });
  await expect(f.port.book(booking)).resolves.toEqual({ status: 'UNKNOWN', action: 'BOOKING' });
  await expect(f.port.book(booking)).resolves.toEqual({ status: 'ATTEMPT_ALREADY_USED' });
  expect(f.book).toHaveBeenCalledOnce();
});

it('hides thrown provider details and keeps the one-shot claim spent', async () => {
  const f = fixture({ relay: async () => { throw new Error('PII + raw stderr + secret'); } });
  const result = await f.port.relay(relay);
  expect(result).toEqual({ status: 'UNKNOWN', action: 'RELAY' });
  expect(JSON.stringify(result)).not.toMatch(/PII|stderr|secret/);
  await expect(f.port.book(booking)).resolves.toEqual({ status: 'ATTEMPT_ALREADY_USED' });
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.book).not.toHaveBeenCalled();
});

it('does not dispatch after the trusted call signal is aborted', async () => {
  const f = fixture();
  f.controller.abort();
  await expect(f.port.book(booking)).resolves.toEqual({ status: 'CALL_CLOSED' });
  expect(f.book).not.toHaveBeenCalled();
});
