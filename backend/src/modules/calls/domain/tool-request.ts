/**
 * Transport DTO validation for `/tools/bookings` and `/tools/relay` (R-05 §3,
 * §10/§12, D-016/D-019/D-078, spec-http-dto MissingField). Pure: no HTTP, no
 * DB. Ordering and output contain only fixed field names — never values, never
 * raw unknown keys. Missing/null/empty/whitespace-only required text counts as
 * missing. Only missing-first ordering lives here; strict format checks run
 * after a complete request. Trusted context is NEVER read from this body.
 */

export type MissingField =
  | 'client_name' | 'contact_phone' | 'vehicle.make' | 'vehicle.model'
  | 'problem_description' | 'slot_id' | 'preferred_time' | 'preferred_time.text';

/** Schema enum order; per-route applicable subset, no duplicates. */
export const MISSING_FIELD_ORDER: readonly MissingField[] = [
  'client_name', 'contact_phone', 'vehicle.make', 'vehicle.model',
  'problem_description', 'slot_id', 'preferred_time', 'preferred_time.text',
];

export const BOOKING_MISSING_FIELDS: readonly MissingField[] =
  ['client_name', 'contact_phone', 'vehicle.make', 'vehicle.model', 'problem_description', 'slot_id'];
export const RELAY_MISSING_FIELDS: readonly MissingField[] =
  ['client_name', 'contact_phone', 'vehicle.make', 'vehicle.model', 'problem_description', 'preferred_time', 'preferred_time.text'];

export const INTENTS = ['NEW_REQUEST', 'RESCHEDULE_REQUEST', 'CANCEL_REQUEST'] as const;
export type RelayIntent = (typeof INTENTS)[number];

export interface ToolVehicle { readonly make: string; readonly model: string }
export interface ToolRequestCommon {
  readonly clientName: string;
  readonly contactPhoneRaw: string;
  readonly vehicle: ToolVehicle;
  readonly problemDescription: string;
}
export type PreferredTime =
  | { readonly kind: 'ANY' }
  | { readonly kind: 'REQUEST'; readonly text: string };

export interface BookingRequest extends ToolRequestCommon { readonly slotId: string }
export interface RelayRequest extends ToolRequestCommon {
  readonly preferredTime: PreferredTime;
  readonly intent: RelayIntent;
  readonly relayToken: string | null;
}

/** Invalid (not merely missing) non-null input. Fixed safe path/code only. */
export class ToolRequestInvalid extends Error {
  constructor(readonly field: string, readonly fieldCode: string) { super(fieldCode); this.name = 'ToolRequestInvalid'; }
}

function missingText(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * D-078 missing scan. Runs BEFORE any format check; returns ALL detected
 * missing applicable fields in schema order. `vehicle` null/missing lists both
 * nested fields; non-null wrong-typed `vehicle` is NOT missing (INVALID_TYPE
 * later); unknown keys are ignored here and rejected in schema phase.
 */
export function scanMissing(route: 'bookings' | 'relay', body: unknown): MissingField[] {
  const missing = new Set<MissingField>();
  const applicable = route === 'bookings' ? BOOKING_MISSING_FIELDS : RELAY_MISSING_FIELDS;
  const obj = isPlainObject(body) ? body : {};

  if (missingText(obj['client_name'])) missing.add('client_name');
  if (missingText(obj['contact_phone'])) missing.add('contact_phone');
  if (missingText(obj['problem_description'])) missing.add('problem_description');

  const vehicle = obj['vehicle'];
  if (vehicle === undefined || vehicle === null) {
    missing.add('vehicle.make'); missing.add('vehicle.model');
  } else if (isPlainObject(vehicle)) {
    if (missingText(vehicle['make'])) missing.add('vehicle.make');
    if (missingText(vehicle['model'])) missing.add('vehicle.model');
  }

  if (route === 'bookings') {
    if (missingText(obj['slot_id'])) missing.add('slot_id');
  } else {
    // Missing preferred_time is NOT silently replaced by ANY.
    if (obj['preferred_time'] === undefined || obj['preferred_time'] === null) {
      missing.add('preferred_time');
    } else if (isPlainObject(obj['preferred_time'])) {
      const pt = obj['preferred_time'];
      if (pt['kind'] === 'REQUEST' && missingText(pt['text'])) missing.add('preferred_time.text');
      // `kind` present-but-unknown / `kind` missing => INVALID_FORMAT later, not missing.
    }
    // non-null wrong-typed preferred_time => INVALID_TYPE later, not missing.
  }

  return MISSING_FIELD_ORDER.filter((f) => applicable.includes(f) && missing.has(f));
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new ToolRequestInvalid(field, 'INVALID_TYPE');
  const trimmed = value.trim();
  if (trimmed === '') throw new ToolRequestInvalid(field, 'REQUIRED');
  if (trimmed.length > max) throw new ToolRequestInvalid(field, 'TOO_LONG');
  return trimmed;
}

function unknownKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(obj).some((k) => !allowed.includes(k))) throw new ToolRequestInvalid('$', 'UNKNOWN_FIELDS');
}

function parseVehicle(value: unknown): ToolVehicle {
  if (!isPlainObject(value)) throw new ToolRequestInvalid('vehicle', 'INVALID_TYPE');
  unknownKeys(value, ['make', 'model']);
  return { make: text(value['make'], 'vehicle.make', 60), model: text(value['model'], 'vehicle.model', 80) };
}

function parseCommon(obj: Record<string, unknown>): ToolRequestCommon {
  // raw trimmed contact; E.164 normalization + country allowlist is application.
  const rawContact = obj['contact_phone'];
  if (typeof rawContact !== 'string') throw new ToolRequestInvalid('contact_phone', 'INVALID_TYPE');
  const contact = rawContact.trim();
  if (contact === '') throw new ToolRequestInvalid('contact_phone', 'REQUIRED');
  return {
    clientName: text(obj['client_name'], 'client_name', 80),
    contactPhoneRaw: contact,
    vehicle: parseVehicle(obj['vehicle']),
    problemDescription: text(obj['problem_description'], 'problem_description', 800),
  };
}

/** Strict schema phase. Call AFTER `scanMissing` returned empty. */
export function parseBookingRequest(body: unknown): BookingRequest {
  if (!isPlainObject(body)) throw new ToolRequestInvalid('$', 'INVALID_TYPE');
  unknownKeys(body, ['client_name', 'contact_phone', 'vehicle', 'problem_description', 'slot_id']);
  const slotId = text(body['slot_id'], 'slot_id', 8192);
  return { ...parseCommon(body), slotId };
}

export function parseRelayRequest(body: unknown): RelayRequest {
  if (!isPlainObject(body)) throw new ToolRequestInvalid('$', 'INVALID_TYPE');
  unknownKeys(body, ['client_name', 'contact_phone', 'vehicle', 'problem_description', 'preferred_time', 'intent', 'relay_token']);
  const preferred = parsePreferredTime(body['preferred_time']);
  const intent = body['intent'];
  if (typeof intent !== 'string') throw new ToolRequestInvalid('intent', 'REQUIRED');
  if (!(INTENTS as readonly string[]).includes(intent)) throw new ToolRequestInvalid('intent', 'INVALID_FORMAT');
  const relayToken = body['relay_token'];
  if (relayToken !== undefined && relayToken !== null && typeof relayToken !== 'string') throw new ToolRequestInvalid('relay_token', 'INVALID_TYPE');
  return { ...parseCommon(body), preferredTime: preferred, intent: intent as RelayIntent, relayToken: relayToken ?? null };
}

function parsePreferredTime(value: unknown): PreferredTime {
  if (!isPlainObject(value)) throw new ToolRequestInvalid('preferred_time', 'INVALID_TYPE');
  const kind = value['kind'];
  if (kind === 'ANY') { unknownKeys(value, ['kind']); return { kind: 'ANY' }; }
  if (kind === 'REQUEST') {
    unknownKeys(value, ['kind', 'text']);
    return { kind: 'REQUEST', text: text(value['text'], 'preferred_time.text', 200) };
  }
  throw new ToolRequestInvalid('preferred_time.kind', 'INVALID_FORMAT');
}

