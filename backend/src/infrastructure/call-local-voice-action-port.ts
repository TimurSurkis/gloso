import { z } from 'zod';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import type { TwilioContactInput } from './twilio-contact-input.js';

export interface CallLocalVoiceContext {
  readonly accountSid: string;
  readonly callSid: string;
  readonly streamSid: string;
  readonly tenantId: string;
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly claimExternalAction: () => boolean;
}

const vehicle = z.strictObject({ make: z.string().min(1).max(60), model: z.string().min(1).max(80) });
const bookingPayload = z.strictObject({
  client_name: z.string().min(1).max(80), vehicle, problem_description: z.string().min(1).max(800), slot_id: z.string().min(1).max(2048),
});
const preferredTime = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ANY') }),
  z.strictObject({ kind: z.literal('REQUEST'), text: z.string().min(1).max(120) }),
]);
const relayPayload = z.strictObject({
  client_name: z.string().min(1).max(80), vehicle, problem_description: z.string().min(1).max(800),
  preferred_time: preferredTime, intent: z.enum(['NEW_REQUEST', 'RESCHEDULE_REQUEST', 'CANCEL_REQUEST']),
  relay_token: z.string().max(2048).nullable(),
});

export type CallLocalBookingPayload = z.infer<typeof bookingPayload>;
export type CallLocalRelayPayload = z.infer<typeof relayPayload>;
type ActionResponse = { readonly status: number; readonly body: unknown };
type ActionHandler = (call: CallContext, body: unknown) => Promise<ActionResponse>;
type ContactSubmit = TwilioContactInput['submit'];

export interface CallLocalVoiceActionUseCases {
  readonly book: ActionHandler;
  readonly relay: ActionHandler;
}

export type CallLocalVoiceActionResult =
  | { readonly status: 'CONTACT_REQUIRED' | 'CALL_CLOSED' | 'INVALID_PAYLOAD' | 'ATTEMPT_ALREADY_USED' }
  | { readonly status: 'COMPLETED'; readonly action: 'BOOKING' | 'RELAY'; readonly result: 'BOOKED' | 'RELAY_ACCEPTED_BY_PROVIDER' }
  | { readonly status: 'NOT_COMPLETED'; readonly action: 'BOOKING' | 'RELAY'; readonly result: string }
  | { readonly status: 'UNKNOWN'; readonly action: 'BOOKING' | 'RELAY' };

export interface CallLocalVoiceActionPort {
  readonly attemptBudget: 1;
  readonly book: (payload: CallLocalBookingPayload) => Promise<CallLocalVoiceActionResult>;
  readonly relay: (payload: CallLocalRelayPayload) => Promise<CallLocalVoiceActionResult>;
}

function responseStatus(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('status' in value) || typeof value.status !== 'number'
    || value.status !== 200
    || !('body' in value) || typeof value.body !== 'object' || value.body === null
    || !('status' in value.body) || typeof value.body.status !== 'string') return null;
  if (value.body.status === 'RELAY_ACCEPTED_BY_PROVIDER'
    && (!('visit_confirmed' in value.body) || value.body.visit_confirmed !== false)) return null;
  return value.body.status;
}

function classify(action: 'BOOKING' | 'RELAY', response: unknown): CallLocalVoiceActionResult {
  const status = responseStatus(response);
  if ((action === 'BOOKING' && status === 'BOOKED')
    || (action === 'RELAY' && status === 'RELAY_ACCEPTED_BY_PROVIDER')) {
    return { status: 'COMPLETED', action, result: status as 'BOOKED' | 'RELAY_ACCEPTED_BY_PROVIDER' };
  }
  if (status === null || status === 'PENDING_VERIFICATION' || status === 'OPERATION_REPLAY') return { status: 'UNKNOWN', action };
  const knownNotCompleted = action === 'BOOKING'
    ? ['BOOKING_FAILED', 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE']
    : ['RELAY_FAILED'];
  return knownNotCompleted.includes(status)
    ? { status: 'NOT_COMPLETED', action, result: status } : { status: 'UNKNOWN', action };
}

/** One operation per live call. Domain dispatch keys use the trusted tenant/call pair. */
export function createCallLocalVoiceActionPort(input: {
  readonly context: CallLocalVoiceContext;
  readonly submitContact: ContactSubmit;
  readonly useCases: CallLocalVoiceActionUseCases;
}): CallLocalVoiceActionPort {
  async function dispatch(action: 'BOOKING' | 'RELAY', payload: unknown): Promise<CallLocalVoiceActionResult> {
    if (input.context.signal.aborted) return { status: 'CALL_CLOSED' };
    const parsed = action === 'BOOKING' ? bookingPayload.safeParse(payload) : relayPayload.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_PAYLOAD' };

    try {
      const submitted = await input.submitContact(parsed.data, async (contactCall, request) => {
        if (input.context.signal.aborted) return { kind: 'CLOSED' as const };
        if (contactCall.tenantId !== input.context.tenantId || contactCall.callId !== input.context.callId)
          return { kind: 'CONTEXT_MISMATCH' as const };
        if (!input.context.claimExternalAction()) return { kind: 'USED' as const };

        // Do not accept any identity or contact from the payload. TwilioContactInput
        // inserted the selected contact; every other authority comes from this context.
        const trusted: CallContext = { tenantId: input.context.tenantId, callId: input.context.callId,
          binding: input.context.callSid };
        try {
          const result = await (action === 'BOOKING' ? input.useCases.book : input.useCases.relay)(trusted, request);
          return { kind: 'RESULT' as const, result };
        } catch {
          // Once dispatched, failures are UNKNOWN. The one-shot claim remains spent.
          return { kind: 'UNKNOWN' as const };
        }
      });
      if (submitted.status === 'CONTACT_REQUIRED') return { status: 'CONTACT_REQUIRED' };
      switch (submitted.result.kind) {
        case 'CLOSED': case 'CONTEXT_MISMATCH': return { status: 'CALL_CLOSED' };
        case 'USED': return { status: 'ATTEMPT_ALREADY_USED' };
        case 'UNKNOWN': return { status: 'UNKNOWN', action };
        case 'RESULT': return classify(action, submitted.result.result);
      }
    } catch {
      // Never return raw provider, database, or contact data through the voice port.
      return { status: 'UNKNOWN', action };
    }
  }

  return Object.freeze({ attemptBudget: 1 as const,
    book: (payload: CallLocalBookingPayload) => dispatch('BOOKING', payload),
    relay: (payload: CallLocalRelayPayload) => dispatch('RELAY', payload),
  });
}
