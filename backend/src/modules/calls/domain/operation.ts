/**
 * One primary operation per AI call (R-01 §6, R-03 §9). This module owns only
 * the internal state machine: a durable claim, a single `PREPARED -> AUTHORIZED`
 * CAS and a terminal result. It never performs provider HTTP; the caller runs
 * Calendar/SMS outside the database transaction and reports the proven outcome.
 *
 * Nothing here contains caller contact, vehicle/problem text, visit times, slot
 * token strings or SMS bodies. The operation key is derived from a domain-
 * separated HMAC over opaque ids and UTC instants only.
 */

export type PrimaryOperationKind = 'BOOKING' | 'RELAY_SMS';
/** `BOOKING_SMS` is a child notification of a confirmed BOOKING, never a second
 * primary opportunity for the conversation. */
export type OperationKind = PrimaryOperationKind | 'BOOKING_SMS';
export type OperationStatus = 'PENDING' | 'COMPLETED' | 'FAILED' | 'UNCERTAIN';
export type OperationResultCode = 'BOOKED' | 'SLOT_CONFLICT' | 'STALE_SLOT'
  | 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' | 'ACCEPTED_BY_PROVIDER' | 'REJECTED_NO_EFFECT' | 'NOT_SENT'
  | 'PENDING_VERIFICATION';
export type NotificationStatus = 'PENDING' | 'ACCEPTED_BY_PROVIDER' | 'UNKNOWN' | 'NOT_SENT' | 'FAILED';
export type HandlingState = 'OPEN' | 'IN_PROGRESS' | 'UNCERTAIN' | 'HANDLED';

/** R-05 §9 notification projection for a BOOKING child: a missing/in-flight
 * child is PENDING, COMPLETED means provider acceptance, UNKNOWN is never
 * reported as a proven non-delivery, and only NOT_SENT is explicit. */
export function notificationStatusOf(status: OperationStatus,
  resultCode: OperationResultCode | null): NotificationStatus {
  if (status === 'PENDING') return 'PENDING';
  if (status === 'COMPLETED') return 'ACCEPTED_BY_PROVIDER';
  if (status === 'UNCERTAIN') return 'UNKNOWN';
  return resultCode === 'NOT_SENT' ? 'NOT_SENT' : 'FAILED';
}

export interface TrustedOperationContext {
  readonly tenantId: string;
  readonly callId: string;
}

/** Booking claims carry the verified slot facts; Relay has one logical key per
 * conversation regardless of intent or message text. A booking-SMS child key
 * is only its confirmed parent booking. */
export type OperationClaim =
  | { readonly kind: 'BOOKING'; readonly serviceId: string; readonly startAt: Date; readonly endAt: Date;
      readonly configVersion: string }
  | { readonly kind: 'RELAY_SMS' }
  | { readonly kind: 'BOOKING_SMS'; readonly parentOperationId: string };

export const OPERATION_KEY_DOMAIN = 'gloso:operation:v1';
/** Engineering lease default from R-03 §9; it only triggers reconciliation. */
export const OPERATION_LEASE_SECONDS = 30;
const MAX_VERSION = 9_223_372_036_854_775_807n;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const versionPattern = /^(0|[1-9][0-9]{0,18})$/;

export class OperationError extends Error {
  constructor(readonly code: 'OPERATION_INVALID' | 'OPERATION_FAILED') {
    super(code); this.name = 'OperationError';
  }
}

/** Canonical, compact material for the idempotency HMAC. Booking uses only
 * call/service/UTC bounds from the verified slot claims; Relay uses the call
 * and its kind; the child booking SMS uses only its parent booking id. Neither
 * includes the token string, TTL or personal content. */
export function operationKeyMaterial(kind: OperationKind, callId: string, claim: OperationClaim): string {
  if (kind === 'BOOKING') {
    if (claim.kind !== 'BOOKING') throw new OperationError('OPERATION_INVALID');
    return JSON.stringify([OPERATION_KEY_DOMAIN, 'BOOKING', callId, claim.serviceId,
      claim.startAt.toISOString(), claim.endAt.toISOString()]);
  }
  if (kind === 'BOOKING_SMS') {
    if (claim.kind !== 'BOOKING_SMS') throw new OperationError('OPERATION_INVALID');
    return JSON.stringify([OPERATION_KEY_DOMAIN, 'BOOKING_SMS', claim.parentOperationId]);
  }
  if (claim.kind !== 'RELAY_SMS') throw new OperationError('OPERATION_INVALID');
  return JSON.stringify([OPERATION_KEY_DOMAIN, 'RELAY_SMS', callId]);
}

/** A booking visit is a whole number of minutes in the same UTC second grid as
 * the slot token; no rounding to the slot grid is applied here. */
export function validOperationClaim(claim: OperationClaim): boolean {
  if (claim.kind === 'RELAY_SMS') return true;
  if (claim.kind === 'BOOKING_SMS') return uuidPattern.test(claim.parentOperationId);
  const duration = claim.endAt.getTime() - claim.startAt.getTime();
  return uuidPattern.test(claim.serviceId) && versionPattern.test(claim.configVersion)
    && BigInt(claim.configVersion) <= MAX_VERSION
    && Number.isFinite(claim.startAt.getTime()) && Number.isFinite(claim.endAt.getTime())
    && claim.startAt.getTime() % 1_000 === 0 && claim.endAt.getTime() % 1_000 === 0
    && duration > 0 && duration % 60_000 === 0 && duration <= 86_400_000;
}

export type OperationOutcomeInput =
  | { readonly status: 'COMPLETED'; readonly resultCode: 'BOOKED' | 'ACCEPTED_BY_PROVIDER' }
  | { readonly status: 'FAILED'; readonly resultCode: OperationResultCode | null }
  | { readonly status: 'UNCERTAIN' };

const bookingFailures: readonly OperationResultCode[] = ['SLOT_CONFLICT', 'STALE_SLOT',
  'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'REJECTED_NO_EFFECT'];
const smsFailures: readonly OperationResultCode[] = ['REJECTED_NO_EFFECT', 'NOT_SENT'];

export function validOutcome(kind: OperationKind, outcome: OperationOutcomeInput): boolean {
  if (outcome.status === 'COMPLETED')
    return kind === 'BOOKING' ? outcome.resultCode === 'BOOKED' : outcome.resultCode === 'ACCEPTED_BY_PROVIDER';
  if (outcome.status === 'UNCERTAIN') return true;
  if (outcome.resultCode === null) return true;
  return (kind === 'BOOKING' ? bookingFailures : smsFailures).includes(outcome.resultCode);
}

export type ClaimResult =
  | { readonly status: 'CLAIMED'; readonly operationId: string; readonly ownerToken: string;
      readonly ownerVersion: string; readonly expiresAt: Date; readonly operationKind: OperationKind;
      readonly providerProfileRef: string; readonly calendarRef: string | null; readonly externalRef: string | null;
      readonly smsRecipient: string | null }
  | { readonly status: 'OPERATION_REPLAY'; readonly operationId: string;
      readonly operationKind: OperationKind; readonly operationStatus: OperationStatus;
      readonly resultCode: OperationResultCode | null; readonly notificationStatus: NotificationStatus | null }
  | { readonly status: 'CALL_ALREADY_HANDLED' }
  | { readonly status: 'PENDING_VERIFICATION' }
  | { readonly status: 'CALL_NOT_ACTIVE' }
  | { readonly status: 'CALL_CONTEXT_EXPIRED' }
  | { readonly status: 'TENANT_NOT_SERVICEABLE' }
  | { readonly status: 'SERVICE_NOT_FOUND' }
  | { readonly status: 'STALE_SLOT' }
  /** A booking-SMS child may only be claimed for a COMPLETED BOOKING of the
   * same tenant/call; foreign, missing or unfinished parents are refused. */
  | { readonly status: 'PARENT_NOT_ELIGIBLE' }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };

export type AuthorizeResult =
  | { readonly status: 'AUTHORIZED'; readonly operationId: string; readonly ownerVersion: string;
      readonly dispatchAttempt: number }
  | { readonly status: 'NOT_AUTHORIZED'; readonly reason: 'OWNER_MISMATCH' | 'NOT_PREPARED'
      | 'TENANT_NOT_SERVICEABLE' | 'CONFIG_CHANGED' | 'EXPIRED' | 'GATE_NOT_HELD' }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };

export type FinalizeResult =
  | { readonly status: 'APPLIED'; readonly operationStatus: OperationStatus; readonly handlingState: HandlingState }
  | { readonly status: 'REPLAY' }
  | { readonly status: 'OWNER_MISMATCH' }
  | { readonly status: 'INVALID_TRANSITION' }
  | { readonly status: 'EXPIRED' }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };
