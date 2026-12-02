import type { EncryptionPermit } from '../../audit/application/ports.js';
import type { AuthorizeOperation, ClaimOperation, FinalizeOperation, ReplayLookupResult } from '../../calls/application/manage-operation.js';
import type { ClaimResult, OperationOutcomeInput, TrustedOperationContext } from '../../calls/domain/operation.js';
import type { CalendarEventContent, CalendarPort, CalendarTarget } from '../domain/calendar-port.js';
import type { ReconcileRecovery } from './reconcile-recovery.js';
import { CALENDAR_PROTOCOL } from '../domain/calendar-port.js';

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
  | { readonly status: 'COMPLETED'; readonly operationId: string }
  | { readonly status: 'FAILED'; readonly operationId: string;
      readonly resultCode: 'SLOT_CONFLICT' | 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' | 'REJECTED_NO_EFFECT' }
  | { readonly status: 'UNCERTAIN'; readonly operationId: string }
  /** Could not reach dispatch; operation may remain PENDING for reconciliation. */
  | { readonly status: 'NOT_DISPATCHED'; readonly operationId: string | null; readonly reason: string }
  | (Extract<ClaimResult, { status: 'OPERATION_REPLAY' }>)
  | { readonly status: Exclude<ClaimResult['status'], 'OPERATION_REPLAY'> };

export class DispatchBooking {
  constructor(
    private readonly claimOperation: ClaimOperation,
    private readonly authorizeOperation: AuthorizeOperation,
    private readonly finalizeOperation: FinalizeOperation,
    private readonly calendar: CalendarPort,
    /** Optional read-only post-UNKNOWN reconciliation; never re-dispatches. */
    private readonly reconcile?: ReconcileRecovery,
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
      created.status === 'CREATED' ? { status: 'COMPLETED', operationId }
        : created.status === 'REJECTED_NO_CREATE' ? { status: 'FAILED', operationId, resultCode: 'REJECTED_NO_EFFECT' }
          : { status: 'UNCERTAIN', operationId };
    const finalized = await this.finalize(input.trusted, claim.ownerToken, authorized.ownerVersion, operationId, permit, outcome, result);
    // Proven-safe UNKNOWN on the single mutating call: bounded in-memory
    // read-only reconciliation (0/1s/3s). Never a second insert; never blocks
    // the caller; never throws. A restart pass covers anything left over.
    if (finalized.status === 'UNCERTAIN' && created.status === 'UNKNOWN' && this.reconcile !== undefined) {
      void this.reconcile.afterUnknown(input.trusted.tenantId, operationId).catch(() => {});
    }
    return finalized;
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
