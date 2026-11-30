/**
 * CalendarPort (spec-backend-architecture §ports, spec-local-core-contracts §3,
 * spec-booking-recovery R-03). Pure interface; no provider SDK, no HTTP in the
 * domain. Every external change has a proven outcome; ambiguity is `UNKNOWN`,
 * never silently `REJECTED_NO_CREATE`. Calendar is NOT an atomic
 * "create-if-free": the application re-checks busy before insert and no second
 * insert is ever issued for an existing operation.
 *
 * Zero-PII: event content (name/phone/vehicle/problem) exists only in memory
 * for the provider call; nothing is persisted, logged or echoed in errors, and
 * `inspectEvent` uses a partial response (id/status/extendedProperties only).
 */

/** Original calendar + sender profile captured at claim time; a later config
 * change must not redirect an in-flight operation. */
export interface CalendarTarget {
  readonly calendarRef: string;
  readonly profileRef: string;
}

/** Half-open `[startAt,endAt)` UTC interval. */
export interface BusyInterval {
  readonly startAt: Date;
  readonly endAt: Date;
}

export type CalendarReadBusyResult =
  | { readonly status: 'AVAILABLE'; readonly busy: readonly BusyInterval[] }
  /** A nested calendar error is NOT empty busy. */
  | { readonly status: 'UNAVAILABLE' };

/** Safe technical marker stored in extendedProperties.private; no PII, no call/
 * audit id, no secret. `gloso_operation` is a random operation UUID. */
export const CALENDAR_PROTOCOL = 'booking-v1';
export interface CalendarMarker {
  readonly glosoProtocol: typeof CALENDAR_PROTOCOL;
  readonly glosoOperation: string;
}

/** Verified request + visit time, in memory only. */
export interface CalendarEventContent {
  readonly title: string;
  readonly details: string | null;
  readonly customerName: string | null;
  readonly contactPhone: string | null;
  readonly vehicle: { readonly make: string; readonly model: string } | null;
}

export interface CalendarCreateRequest {
  readonly target: CalendarTarget;
  /** Stable event id (`operations.external_ref`, 32 lowercase hex). */
  readonly eventId: string;
  readonly marker: CalendarMarker;
  readonly content: CalendarEventContent;
  readonly startAt: Date;
  readonly endAt: Date;
}

export type CalendarCreateResult =
  /** Requires id/marker/confirmed-status partial response; incomplete -> UNKNOWN. */
  | { readonly status: 'CREATED' }
  /** Proven terminal refusal of the single mutating call, no effect, no retry. */
  | { readonly status: 'REJECTED_NO_CREATE' }
  /** Timeout/abort/parse/unexplained answer: conservative unknown. */
  | { readonly status: 'UNKNOWN' };

export type CalendarInspectResult =
  /** id + both markers match and status=confirmed. */
  | { readonly status: 'MATCHED' }
  /** NOT_FOUND does NOT prove CONFIRMED_NOT_CREATED. */
  | { readonly status: 'NOT_FOUND' }
  /** Foreign/missing marker, unsupported/cancelled status, incomplete answer. */
  | { readonly status: 'MISMATCH' }
  | { readonly status: 'UNAVAILABLE' };

export interface CalendarPort {
  readBusy(target: CalendarTarget, rangeStart: Date, rangeEnd: Date): Promise<CalendarReadBusyResult>;
  /** Max ONE mutating call per authorization; no SDK/HTTP/redirect retries. */
  createEvent(request: CalendarCreateRequest): Promise<CalendarCreateResult>;
  /** Read-only, original calendar/profile/event id + expected marker. */
  inspectEvent(target: CalendarTarget, eventId: string, marker: CalendarMarker): Promise<CalendarInspectResult>;
}
