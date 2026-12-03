import type { EncryptionPermit } from '../../audit/application/ports.js';
import type { AuthorizeOperation, ClaimOperation, FinalizeOperation, ReplayLookupResult } from '../../calls/application/manage-operation.js';
import type { ClaimResult, NotificationStatus, OperationOutcomeInput, TrustedOperationContext } from '../../calls/domain/operation.js';
import { notificationStatusOf } from '../../calls/domain/operation.js';
import type { CalendarEventContent, CalendarPort, CalendarTarget } from '../domain/calendar-port.js';
import type { ReconcileRecovery } from './reconcile-recovery.js';
import { CALENDAR_PROTOCOL } from '../domain/calendar-port.js';
import type { SmsPort, SmsSendResult } from '../../relay/domain/sms-port.js';
import type { BookingSmsInput, RenderedBookingSms } from './booking-sms.js';
import { renderBookingSms } from './booking-sms.js';

/**
 * DispatchBooking (R-01 §6, R-03 §9, D-057/D-058). Orchestrates exactly one
 * BOOKING operation:
 *
 *   claim (tx, commit) -> authorize (single PREPARED->AUTHORIZED CAS, tx)
 *   -> re-check busy (OUTSIDE tx) -> at most ONE createEvent (OUTSIDE tx)
 *   -> finalize (tx).
 *
 * No provider HTTP ever runs inside a PostgreSQL transaction. No second insert
 * is issued for an existing operation. UNKNOWN conservatively becomes
 * UNCERTAIN; a proven no-effect before insert becomes FAILED. Personal request
 * content is in-memory only and never reaches the repository. Caller inputs
 * are re-validated downstream; this is not proof of slot ownership.
 */

export interface VerifiedSlotFacts {
  readonly serviceId: string;
  readonly startAt: Date;
  readonly endAt: Date;
  readonly configVersion: string;
}

export interface DispatchBookingInput {
  readonly trusted: TrustedOperationContext;
  readonly slot: VerifiedSlotFacts;
  readonly content: CalendarEventContent;
}

export type DispatchBookingResult =
  | { readonly status: 'COMPLETED'; readonly operationId: string; readonly notificationStatus: NotificationStatus }
  | { readonly status: 'FAILED'; readonly operationId: string;
      readonly resultCode: 'SLOT_CONFLICT' | 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' | 'REJECTED_NO_EFFECT' }
  | { readonly status: 'UNCERTAIN'; readonly operationId: string }
  /** Could not reach dispatch; operation may remain PENDING for reconciliation. */
  | { readonly status: 'NOT_DISPATCHED'; readonly operationId: string | null; readonly reason: string }
  | (Extract<ClaimResult, { status: 'OPERATION_REPLAY' }>)
  | { readonly status: Exclude<ClaimResult['status'], 'OPERATION_REPLAY'> };

/** Post-BOOKING staff notification. The child SMS is best-effort: it can never
 * change the confirmed visit or open a second primary operation. */
export interface BookingNotificationOptions {
  readonly sms: SmsPort;
  readonly render?: (input: BookingSmsInput) => RenderedBookingSms;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const BOOKING_NOTIFICATION_MAX_ATTEMPTS = 3;
export const BOOKING_NOTIFICATION_RETRY_DELAYS_MS = [1_000, 3_000] as const;

export class DispatchBooking {
  constructor(
    private readonly claimOperation: ClaimOperation,
    private readonly authorizeOperation: AuthorizeOperation,
    private readonly finalizeOperation: FinalizeOperation,
    private readonly calendar: CalendarPort,
    /** Optional read-only post-UNKNOWN reconciliation; never re-dispatches. */
    private readonly reconcile?: ReconcileRecovery,
    /** Optional staff SMS notification after a proven BOOKING. */
    private readonly notification?: BookingNotificationOptions,
  ) {}

  /** Read-only replay lookup for an expired signed slot; never inserts. */
  lookup(trusted: TrustedOperationContext, slot: VerifiedSlotFacts): Promise<ReplayLookupResult | null> {
    return this.claimOperation.lookup(trusted, { kind: 'BOOKING', serviceId: slot.serviceId,
      startAt: slot.startAt, endAt: slot.endAt, configVersion: slot.configVersion });
  }

  async execute(input: DispatchBookingInput, permit: EncryptionPermit): Promise<DispatchBookingResult> {
    const claim = await this.claimOperation.execute(input.trusted, { kind: 'BOOKING',
      serviceId: input.slot.serviceId, startAt: input.slot.startAt, endAt: input.slot.endAt,
      configVersion: input.slot.configVersion });

    if (claim.status !== 'CLAIMED') return claim;
    if (claim.operationKind !== 'BOOKING' || claim.calendarRef === null || claim.externalRef === null)
      return { status: 'NOT_DISPATCHED', operationId: claim.operationId, reason: 'DEPENDENCY_UNAVAILABLE' };

    const target: CalendarTarget = { calendarRef: claim.calendarRef, profileRef: claim.providerProfileRef };
    const operationId = claim.operationId;

    // Single dispatch right. Loser of the CAS never touches the provider.
    const authorized = await this.authorizeOperation.execute(input.trusted, { operationId,
      ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: input.slot.configVersion });
    if (authorized.status !== 'AUTHORIZED')
      return { status: 'NOT_DISPATCHED', operationId, reason: authorized.status === 'NOT_AUTHORIZED'
        ? `NOT_AUTHORIZED:${authorized.reason}` : authorized.status };

    // Re-check availability outside any transaction, just before insert.
    let busy;
    try {
      busy = await this.calendar.readBusy(target, input.slot.startAt, input.slot.endAt);
    } catch { busy = { status: 'UNAVAILABLE' as const }; }
    if (busy.status === 'UNAVAILABLE')
      return this.finalize(input.trusted, claim.ownerToken, authorized.ownerVersion, operationId, permit,
        { status: 'FAILED', resultCode: 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' },
        { status: 'FAILED', operationId, resultCode: 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' });
    const conflict = busy.busy.some((b) => b.startAt.getTime() < input.slot.endAt.getTime()
      && b.endAt.getTime() > input.slot.startAt.getTime());
    if (conflict)
      return this.finalize(input.trusted, claim.ownerToken, authorized.ownerVersion, operationId, permit,
        { status: 'FAILED', resultCode: 'SLOT_CONFLICT' }, { status: 'FAILED', operationId, resultCode: 'SLOT_CONFLICT' });

    // At most ONE mutating provider call; no retries after timeout/redirect.
    let created;
    try {
      created = await this.calendar.createEvent({ target, eventId: claim.externalRef,
        marker: { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: operationId },
        content: input.content, startAt: input.slot.startAt, endAt: input.slot.endAt });
    } catch { created = { status: 'UNKNOWN' as const }; }

    const outcome: OperationOutcomeInput =
      created.status === 'CREATED' ? { status: 'COMPLETED', resultCode: 'BOOKED' }
        : created.status === 'REJECTED_NO_CREATE' ? { status: 'FAILED', resultCode: 'REJECTED_NO_EFFECT' }
          : { status: 'UNCERTAIN' };
    const result: DispatchBookingResult =
      created.status === 'CREATED' ? { status: 'COMPLETED', operationId, notificationStatus: 'PENDING' }
        : created.status === 'REJECTED_NO_CREATE' ? { status: 'FAILED', operationId, resultCode: 'REJECTED_NO_EFFECT' }
          : { status: 'UNCERTAIN', operationId };
    const finalized = await this.finalize(input.trusted, claim.ownerToken, authorized.ownerVersion, operationId, permit, outcome, result);
    // Proven-safe UNKNOWN on the single mutating call: bounded in-memory
    // read-only reconciliation (0/1s/3s). Never a second insert; never blocks
    // the caller; never throws. A restart pass covers anything left over.
    if (finalized.status === 'UNCERTAIN' && created.status === 'UNKNOWN' && this.reconcile !== undefined) {
      void this.reconcile.afterUnknown(input.trusted.tenantId, operationId).catch(() => {});
    }
    // Staff SMS is a separate child result after the confirmed visit. It can
    // never turn BOOKED into a failure or create a second primary operation.
    if (finalized.status === 'COMPLETED' && created.status === 'CREATED' && this.notification !== undefined) {
      const notificationStatus = await this.notify(input.trusted, operationId, input.content, input.slot, permit);
      return { ...finalized, notificationStatus };
    }
    return finalized;
  }

  /**
   * Child BOOKING_SMS notification: claim -> render -> authorize -> send
   * (bounded in-memory retry) -> finalize. The caller gets a separate
   * notification projection; the confirmed visit is never rolled back.
   */
  private async notify(trusted: TrustedOperationContext, parentOperationId: string,
    content: CalendarEventContent, slot: VerifiedSlotFacts, permit: EncryptionPermit): Promise<NotificationStatus> {
    const options = this.notification;
    if (options === undefined) return 'PENDING';
    try {
      const claim = await this.claimOperation.execute(trusted, { kind: 'BOOKING_SMS', parentOperationId });
      if (claim.status === 'OPERATION_REPLAY')
        return notificationStatusOf(claim.operationStatus, claim.resultCode);
      if (claim.status !== 'CLAIMED' || claim.operationKind !== 'BOOKING_SMS') return 'PENDING';

      let rendered: RenderedBookingSms;
      try {
        rendered = (options.render ?? renderBookingSms)({ content, startAt: slot.startAt, endAt: slot.endAt });
      } catch { rendered = { status: 'TOO_LONG' }; }
      const recipient = claim.smsRecipient;
      if (rendered.status === 'TOO_LONG' || recipient === null || claim.providerProfileRef.length === 0) {
        await this.finalizeNotification(trusted, claim, claim.ownerVersion, permit,
          { status: 'FAILED', resultCode: 'NOT_SENT' });
        return notificationStatusOf('FAILED', 'NOT_SENT');
      }

      const authorized = await this.authorizeOperation.execute(trusted, { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion });
      if (authorized.status !== 'AUTHORIZED') return 'PENDING';

      // Limited in-memory retry; only proven transient no-accept; never blind.
      const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
      let result: SmsSendResult;
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          result = await options.sms.send({ recipient, senderProfileRef: claim.providerProfileRef,
            body: rendered.body });
        } catch { result = { status: 'UNKNOWN' }; }
        if (result.status !== 'REJECTED_TRANSIENT_NO_ACCEPT' || attempt >= BOOKING_NOTIFICATION_MAX_ATTEMPTS) break;
        await sleep(BOOKING_NOTIFICATION_RETRY_DELAYS_MS[attempt - 1] ?? 3_000);
      }

      const notificationOutcome: OperationOutcomeInput =
        result.status === 'ACCEPTED' ? { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' }
          : result.status === 'UNKNOWN' ? { status: 'UNCERTAIN' }
            : { status: 'FAILED', resultCode: result.status === 'REJECTED_PERMANENT_NO_ACCEPT'
              ? 'REJECTED_NO_EFFECT' : 'NOT_SENT' };
      const applied = await this.finalizeNotification(trusted, claim, authorized.ownerVersion, permit,
        notificationOutcome);
      if (!applied) return 'PENDING';
      const resultCode = notificationOutcome.status === 'UNCERTAIN' ? null : notificationOutcome.resultCode;
      return notificationStatusOf(notificationOutcome.status, resultCode);
    } catch { return 'UNKNOWN'; }
  }

  private async finalizeNotification(trusted: TrustedOperationContext,
    claim: Extract<ClaimResult, { status: 'CLAIMED' }>, ownerVersion: string,
    permit: EncryptionPermit, outcome: OperationOutcomeInput): Promise<boolean> {
    const applied = await this.finalizeOperation.execute(trusted,
      { operationId: claim.operationId, ownerToken: claim.ownerToken, ownerVersion, outcome }, permit);
    return applied.status === 'APPLIED' || applied.status === 'REPLAY';
  }

  private async finalize(trusted: TrustedOperationContext, ownerToken: string, ownerVersion: string,
    operationId: string, permit: EncryptionPermit, outcome: OperationOutcomeInput,
    result: DispatchBookingResult): Promise<DispatchBookingResult> {
    const applied = await this.finalizeOperation.execute(trusted,
      { operationId, ownerToken, ownerVersion, outcome }, permit);
    // An already-applied final is not re-applied; the caller still learns the
    // provider fact. Nothing is re-dispatched on REPLAY/OWNER_MISMATCH.
    if (applied.status === 'OWNER_MISMATCH') return { status: 'NOT_DISPATCHED', operationId, reason: 'OWNER_MISMATCH' };
    if (applied.status === 'INVALID_TRANSITION') return { status: 'NOT_DISPATCHED', operationId, reason: 'INVALID_TRANSITION' };
    if (applied.status === 'EXPIRED') return { status: 'NOT_DISPATCHED', operationId, reason: 'EXPIRED' };
    if (applied.status === 'DEPENDENCY_UNAVAILABLE') return { status: 'NOT_DISPATCHED', operationId, reason: 'DEPENDENCY_UNAVAILABLE' };
    return result;
  }
}
