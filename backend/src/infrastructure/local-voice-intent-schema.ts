import { z } from 'zod';
import { scanMissing, type MissingField } from '../modules/calls/domain/tool-request.js';

const rawPhone = /(?<!\w)\+?\d(?:[\s().-]*\d){7,}(?!\w)/u;
const obviousSecret = /(?:\b(?:bearer|authorization|api[_ -]?key|secret|token)\s*[:= ]\s*\S{8,}|\bsk-[A-Za-z0-9_-]{12,}\b|\b[A-Fa-f0-9]{32,}\b|\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/iu;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function safeText(max: number) {
  return z.string().trim().min(1).max(max).refine((value) => !controls.test(value)
    && !rawPhone.test(value) && !obviousSecret.test(value));
}

const vehicle = z.strictObject({ make: safeText(60), model: safeText(80) });
const preferredTime = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ANY') }),
  z.strictObject({ kind: z.literal('REQUEST'), text: safeText(120) }),
]);

export const LocalIntentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ version: z.literal(1), kind: z.literal('CLARIFY_D078'),
    missingFields: z.array(z.enum(['service', 'timeWindow', 'clientName', 'vehicleMake', 'vehicleModel', 'problemDescription']))
      .min(1).max(6).refine((fields) => new Set(fields).size === fields.length),
    reply: safeText(240) }),
  z.strictObject({ version: z.literal(1), kind: z.literal('CHECK_AVAILABILITY'), serviceId: z.uuid().nullable(),
    rangeStart: z.iso.datetime({ offset: true }), rangeEnd: z.iso.datetime({ offset: true }),
    limit: z.number().int().min(1).max(20).optional() })
    .refine((value) => Date.parse(value.rangeStart) < Date.parse(value.rangeEnd)),
  z.strictObject({ version: z.literal(1), kind: z.literal('BOOK_SLOT'),
    slotRef: z.string().min(1).max(32).regex(/^[a-zA-Z0-9_-]{1,32}$/), clientName: safeText(80),
    vehicle, problemDescription: safeText(800) }),
  z.strictObject({ version: z.literal(1), kind: z.literal('RELAY_REQUEST'),
    intent: z.enum(['NEW_REQUEST', 'RESCHEDULE_REQUEST', 'CANCEL_REQUEST']), preferredTime,
    clientName: safeText(80), vehicle, problemDescription: safeText(800) }),
  z.strictObject({ version: z.literal(1), kind: z.literal('END_CALL'), outcome: z.enum(['COMPLETED', 'ABANDONED']) }),
]);

export type LocalIntent = z.infer<typeof LocalIntentSchema>;

const modelFieldNames = {
  client_name: 'clientName',
  contact_phone: null, // Contact is collected separately by the voice transport.
  'vehicle.make': 'vehicleMake',
  'vehicle.model': 'vehicleModel',
  problem_description: 'problemDescription',
  slot_id: 'slotRef',
  preferred_time: 'preferredTime',
  'preferred_time.text': 'preferredTime.text',
} as const satisfies Record<MissingField, string | null>;

type LocalMissingField = NonNullable<(typeof modelFieldNames)[MissingField]>;

export type LocalIntentParseResult =
  | { readonly status: 'VALID'; readonly intent: LocalIntent }
  | { readonly status: 'INCOMPLETE_REQUEST'; readonly missing_fields: readonly LocalMissingField[] }
  | { readonly status: 'INVALID' | 'INJECTION' };

const deniedKeys = new Set([
  'contact_phone', 'contactphone', 'from', 'to', 'phone', 'tenantid', 'tenant_id', 'callid', 'call_id',
  'accountsid', 'account_sid', 'callsid', 'call_sid', 'streamsid', 'stream_sid', 'provider_ai_ref', 'providerairef',
  'relay_token', 'relaytoken', 'slot_id', 'slotid', 'slottoken', 'idempotencykey', 'idempotency_key',
  'token', 'authorization', 'secret',
]);

function containsDeniedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsDeniedKey);
  if (typeof value !== 'object' || value === null) return false;
  for (const [key, nested] of Object.entries(value)) {
    if (deniedKeys.has(key.toLocaleLowerCase('en-US')) || containsDeniedKey(nested)) return true;
  }
  return false;
}

/** Parse exactly one JSON object. No raw model output is returned on failure. */
export function parseLocalIntentJson(raw: string): LocalIntentParseResult {
  if (raw.length === 0 || Buffer.byteLength(raw, 'utf8') > 16 * 1024) return { status: 'INVALID' };
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { return { status: 'INVALID' }; }
  if (Array.isArray(value) || typeof value !== 'object' || value === null) return { status: 'INVALID' };
  if (containsDeniedKey(value)) return { status: 'INJECTION' };
  const parsed = LocalIntentSchema.safeParse(value);
  if (parsed.success) return { status: 'VALID', intent: parsed.data };

  const fields = value as Record<string, unknown>;
  if (fields.version === 1 && (fields.kind === 'BOOK_SLOT' || fields.kind === 'RELAY_REQUEST')) {
    const route = fields.kind === 'BOOK_SLOT' ? 'bookings' : 'relay';
    const missing = scanMissing(route, {
      client_name: fields.clientName,
      vehicle: fields.vehicle,
      problem_description: fields.problemDescription,
      slot_id: fields.slotRef,
      preferred_time: fields.preferredTime,
    }).map((field) => modelFieldNames[field]).filter((field) => field !== null);
    if (missing.length > 0) return { status: 'INCOMPLETE_REQUEST', missing_fields: missing };
  }
  return { status: 'INVALID' };
}
