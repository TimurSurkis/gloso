import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import { RELAY_REASONS } from '../modules/relay/domain/relay-token.js';
import type { TwilioContactInput } from './twilio-contact-input.js';
import { safeText } from './local-voice-intent-schema.js';

export interface CallLocalVoiceContext {
  readonly accountSid: string;
  readonly callSid: string;
  readonly streamSid: string;
  readonly tenantId: string;
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly claimExternalAction: () => boolean;
}

const vehicle = z.strictObject({ make: safeText(60), model: safeText(80) });
const bookingPayload = z.strictObject({ client_name: safeText(80), vehicle,
  problem_description: safeText(800), slotRef: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/) });
const relayPayload = z.strictObject({ client_name: safeText(80), vehicle,
  problem_description: safeText(800),
  preferred_time: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ANY') }),
    z.strictObject({ kind: z.literal('REQUEST'), text: safeText(120) }),
  ]), intent: z.enum(['NEW_REQUEST', 'RESCHEDULE_REQUEST', 'CANCEL_REQUEST']) });
const availabilityPayload = z.strictObject({ service_id: z.uuid().nullable(),
  range_start: z.iso.datetime({ offset: true }), range_end: z.iso.datetime({ offset: true }),
  limit: z.number().int().min(1).max(20).optional() })
  .refine((value) => Date.parse(value.range_start) < Date.parse(value.range_end));

export type CallLocalBookingPayload = z.infer<typeof bookingPayload>;
export type CallLocalRelayPayload = z.infer<typeof relayPayload>;
export type CallLocalAvailabilityRequest = z.infer<typeof availabilityPayload>;
type ActionResponse = { readonly status: number; readonly body: unknown };
type ActionHandler = (call: CallContext, body: unknown) => Promise<ActionResponse>;
type ContactSubmit = TwilioContactInput['submit'];

export interface CallLocalVoiceActionUseCases {
  readonly availability: (call: CallContext, body: unknown, serviceName?: string) => Promise<ActionResponse>;
  readonly book: ActionHandler;
  readonly relay: ActionHandler;
}
export type CallLocalVoiceActionResult =
  | { readonly status: 'CONTACT_REQUIRED' | 'CALL_CLOSED' | 'INVALID_PAYLOAD' | 'ATTEMPT_ALREADY_USED'
    | 'INVALID_SLOT_REF' | 'RELAY_NOT_ALLOWED' }
  | { readonly status: 'COMPLETED'; readonly action: 'BOOKING' | 'RELAY'; readonly result: 'BOOKED' | 'RELAY_ACCEPTED_BY_PROVIDER' }
  | { readonly status: 'NOT_COMPLETED'; readonly action: 'BOOKING' | 'RELAY'; readonly result: string }
  | { readonly status: 'UNKNOWN'; readonly action: 'BOOKING' | 'RELAY' };
export type CallLocalAvailabilityResult =
  | { readonly status: 'SLOTS_AVAILABLE'; readonly slots: readonly { slotRef: string; startAt: string; endAt: string }[];
    readonly truncated: boolean; readonly nextRangeStart: string | null }
  | { readonly status: 'RELAY_REQUIRED'; readonly reason: string }
  | { readonly status: 'NO_SLOTS' | 'CALL_ALREADY_HANDLED' | 'PENDING_VERIFICATION' | 'UNKNOWN' };

const relayAvailabilityReasons = new Set<string>([...RELAY_REASONS, 'WORKSHOP_RELAY_MODE', 'CALENDAR_RECOVERY_REQUIRED']);

export function isRelayAvailabilityReason(reason: string): boolean {
  return relayAvailabilityReasons.has(reason);
}

export interface CallLocalVoiceActionPort {
  readonly attemptBudget: 1;
  readonly availability: (request: CallLocalAvailabilityRequest, serviceName?: string) => Promise<CallLocalAvailabilityResult>;
  readonly book: (payload: CallLocalBookingPayload) => Promise<CallLocalVoiceActionResult>;
  readonly relay: (payload: CallLocalRelayPayload) => Promise<CallLocalVoiceActionResult>;
  readonly fallbackRelay: (payload: CallLocalRelayPayload) => Promise<CallLocalVoiceActionResult>;
  readonly close: () => void;
}

function trustedCall(context: CallLocalVoiceContext): CallContext {
  return { tenantId: context.tenantId, callId: context.callId, binding: context.callSid };
}
function response(value: unknown): ActionResponse | null {
  if (typeof value !== 'object' || value === null || !('status' in value) || typeof value.status !== 'number'
    || !('body' in value) || typeof value.body !== 'object' || value.body === null) return null;
  return value as ActionResponse;
}
function resultStatus(value: unknown): string | null {
  const result = response(value);
  if (result?.status !== 200) return null;
  const body = result.body as Record<string, unknown>;
  if (typeof body.status !== 'string') return null;
  if (body.status === 'RELAY_ACCEPTED_BY_PROVIDER' && body.visit_confirmed !== false) return null;
  return body.status;
}
function classify(action: 'BOOKING' | 'RELAY', value: unknown): CallLocalVoiceActionResult {
  const status = resultStatus(value);
  if ((action === 'BOOKING' && status === 'BOOKED')
    || (action === 'RELAY' && status === 'RELAY_ACCEPTED_BY_PROVIDER'))
    return { status: 'COMPLETED', action, result: status as 'BOOKED' | 'RELAY_ACCEPTED_BY_PROVIDER' };
  if (status === null || status === 'PENDING_VERIFICATION' || status === 'OPERATION_REPLAY')
    return { status: 'UNKNOWN', action };
  const safe = action === 'BOOKING'
    ? ['BOOKING_FAILED', 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE'] : ['RELAY_FAILED'];
  return safe.includes(status) ? { status: 'NOT_COMPLETED', action, result: status } : { status: 'UNKNOWN', action };
}

/** Binds availability proofs and mutations to one in-memory, authenticated call. */
export function createCallLocalVoiceActionPort(input: {
  readonly context: CallLocalVoiceContext;
  readonly submitContact: ContactSubmit;
  readonly useCases: CallLocalVoiceActionUseCases;
}): CallLocalVoiceActionPort {
  const slots = new Map<string, { tenantId: string; callId: string; slotId: string }>();
  let relayToken: string | null = null;
  let relayFallbackAllowed = false;
  let closed = false;

  async function availability(payload: CallLocalAvailabilityRequest, serviceName?: string): Promise<CallLocalAvailabilityResult> {
    if (closed || input.context.signal.aborted) return { status: 'UNKNOWN' };
    slots.clear();
    relayToken = null;
    relayFallbackAllowed = false;
    const parsed = availabilityPayload.safeParse(payload);
    if (!parsed.success) return { status: 'UNKNOWN' };
    try {
      const call = trustedCall(input.context);
      const result = response(serviceName === undefined
        ? await input.useCases.availability(call, parsed.data)
        : await input.useCases.availability(call, parsed.data, serviceName));
      if (result?.status !== 200 || typeof (result.body as Record<string, unknown>).status !== 'string')
        return { status: 'UNKNOWN' };
      const body = result.body as Record<string, unknown>;
      if (body.status === 'RELAY_REQUIRED') {
        const reason = 'reason' in body && typeof body.reason === 'string' ? body.reason : '';
        const proof = 'relay_token' in body && typeof body.relay_token === 'string' ? body.relay_token : null;
        relayToken = proof !== null && proof.length <= 2048 ? proof : null;
        relayFallbackAllowed = isRelayAvailabilityReason(reason) || relayToken !== null;
        return { status: 'RELAY_REQUIRED', reason };
      }
      if (body.status === 'NO_SLOTS') {
        const proof = 'relay_token' in body && typeof body.relay_token === 'string' ? body.relay_token : null;
        relayToken = proof !== null && proof.length <= 2048 ? proof : null;
        relayFallbackAllowed = relayToken !== null;
        return { status: 'NO_SLOTS' };
      }
      if (body.status === 'CALL_ALREADY_HANDLED') return { status: 'CALL_ALREADY_HANDLED' };
      if (body.status === 'PENDING_VERIFICATION') return { status: 'PENDING_VERIFICATION' };
      if (body.status !== 'SLOTS_AVAILABLE' || !('slots' in body) || !Array.isArray(body.slots)) return { status: 'UNKNOWN' };
      const exposed: { slotRef: string; startAt: string; endAt: string }[] = [];
      for (const item of body.slots) {
        if (typeof item !== 'object' || item === null || !('slot_id' in item) || typeof item.slot_id !== 'string'
          || item.slot_id.length < 1 || item.slot_id.length > 2048 || !('start_at' in item) || typeof item.start_at !== 'string'
          || !('end_at' in item) || typeof item.end_at !== 'string') return { status: 'UNKNOWN' };
        let slotRef = randomBytes(12).toString('base64url');
        while (slots.has(slotRef)) slotRef = randomBytes(12).toString('base64url');
        slots.set(slotRef, { tenantId: input.context.tenantId, callId: input.context.callId, slotId: item.slot_id });
        exposed.push({ slotRef, startAt: item.start_at, endAt: item.end_at });
      }
      return { status: 'SLOTS_AVAILABLE', slots: exposed, truncated: 'truncated' in body && body.truncated === true,
        nextRangeStart: 'next_range_start' in body && typeof body.next_range_start === 'string' ? body.next_range_start : null };
    } catch { return { status: 'UNKNOWN' }; }
  }

  async function dispatch(action: 'BOOKING' | 'RELAY', payload: unknown, fallback = false): Promise<CallLocalVoiceActionResult> {
    if (closed || input.context.signal.aborted) return { status: 'CALL_CLOSED' };
    const parsed = action === 'BOOKING' ? bookingPayload.safeParse(payload) : relayPayload.safeParse(payload);
    if (!parsed.success) return { status: 'INVALID_PAYLOAD' };
    if (fallback && (action !== 'RELAY' || !relayFallbackAllowed
      || (parsed.data as CallLocalRelayPayload).intent !== 'NEW_REQUEST')) return { status: 'RELAY_NOT_ALLOWED' };
    const slotRef = action === 'BOOKING' ? (parsed.data as CallLocalBookingPayload).slotRef : null;
    const slot = slotRef === null ? undefined : slots.get(slotRef);
    if (action === 'BOOKING' && (slot === undefined || slot.tenantId !== input.context.tenantId || slot.callId !== input.context.callId))
      return { status: 'INVALID_SLOT_REF' };
    try {
      const body = action === 'BOOKING'
        ? { client_name: (parsed.data as CallLocalBookingPayload).client_name,
          vehicle: (parsed.data as CallLocalBookingPayload).vehicle,
          problem_description: (parsed.data as CallLocalBookingPayload).problem_description,
          slot_id: slot!.slotId }
        : { ...(parsed.data as CallLocalRelayPayload), relay_token: relayToken };
      const submitted = await input.submitContact(body, async (contactCall, request) => {
        if (input.context.signal.aborted || contactCall.tenantId !== input.context.tenantId
          || contactCall.callId !== input.context.callId) return { kind: 'CLOSED' as const };
        if (!input.context.claimExternalAction()) return { kind: 'USED' as const };
        try {
          const result = await (action === 'BOOKING' ? input.useCases.book : input.useCases.relay)(trustedCall(input.context), request);
          return { kind: 'RESULT' as const, result };
        } catch { return { kind: 'UNKNOWN' as const }; }
      });
      if (submitted.status === 'CONTACT_REQUIRED') return { status: 'CONTACT_REQUIRED' };
      switch (submitted.result.kind) {
        case 'CLOSED': return { status: 'CALL_CLOSED' };
        case 'USED': return { status: 'ATTEMPT_ALREADY_USED' };
        case 'UNKNOWN': return { status: 'UNKNOWN', action };
        case 'RESULT': return classify(action, submitted.result.result);
      }
      return { status: 'UNKNOWN', action };
    } catch { return { status: 'UNKNOWN', action }; }
    finally {
      if (slotRef !== null) slots.delete(slotRef);
      if (input.context.signal.aborted) close();
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    slots.clear();
    relayToken = null;
    relayFallbackAllowed = false;
  }
  return Object.freeze({ attemptBudget: 1 as const, availability,
    book: (payload: CallLocalBookingPayload) => dispatch('BOOKING', payload),
    relay: (payload: CallLocalRelayPayload) => dispatch('RELAY', payload),
    fallbackRelay: (payload: CallLocalRelayPayload) => dispatch('RELAY', payload, true), close });
}
