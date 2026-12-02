import type { EncryptionPermit } from '../../audit/application/ports.js';
import type { AuthorizeOperation, ClaimOperation, FinalizeOperation, ReplayLookupResult } from '../../calls/application/manage-operation.js';
import type { ClaimResult, OperationOutcomeInput, TrustedOperationContext } from '../../calls/domain/operation.js';
import type { SmsPort, SmsSendResult } from '../domain/sms-port.js';

/**
 * DispatchRelay (R-01 §6, R-02, D-028..D-031, D-058). One logical RELAY_SMS
 * operation per conversation:
 *
 *   claim (tx, commit) -> authorize (single PREPARED->AUTHORIZED CAS, tx)
 *   -> SmsPort.send (OUTSIDE tx) -> finalize (tx).
 *
 * Fixed staff recipient + sender profile come from verified tenant config, not
 * caller. Body is in-memory only. Limited in-memory retry (max 3 attempts,
 * 1s/3s) ONLY for proven transient no-accept; permanent and UNKNOWN are never
 * retried; UNKNOWN -> UNCERTAIN without resend. No durable queue. SMS failure
 * does not roll back any already created calendar visit.
 */

export interface DispatchRelayInput {
  readonly trusted: TrustedOperationContext;
  /** Fully rendered, length-checked message body; memory only. */
  readonly body: string;
}

export type DispatchRelayResult =
  | { readonly status: 'COMPLETED'; readonly operationId: string }
  | { readonly status: 'FAILED'; readonly operationId: string; readonly resultCode: 'REJECTED_NO_EFFECT' | 'NOT_SENT' }
  | { readonly status: 'UNCERTAIN'; readonly operationId: string }
  | { readonly status: 'NOT_DISPATCHED'; readonly operationId: string | null; readonly reason: string }
  | (Extract<ClaimResult, { status: 'OPERATION_REPLAY' }>)
  | { readonly status: Exclude<ClaimResult['status'], 'OPERATION_REPLAY'> };

export const RELAY_MAX_ATTEMPTS = 3;
export const RELAY_RETRY_DELAYS_MS = [1_000, 3_000] as const;

export class DispatchRelay {
  constructor(
    private readonly claimOperation: ClaimOperation,
    private readonly authorizeOperation: AuthorizeOperation,
    private readonly finalizeOperation: FinalizeOperation,
    private readonly sms: SmsPort,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => { setTimeout(r, ms); }),
  ) {}

  /** Read-only replay lookup; no operation intent and no SMS. */
  lookup(trusted: TrustedOperationContext): Promise<ReplayLookupResult | null> {
    return this.claimOperation.lookup(trusted, { kind: 'RELAY_SMS' });
  }

  async execute(input: DispatchRelayInput, permit: EncryptionPermit): Promise<DispatchRelayResult> {
    const claim = await this.claimOperation.execute(input.trusted, { kind: 'RELAY_SMS' });
    if (claim.status !== 'CLAIMED') return claim;
    if (claim.operationKind !== 'RELAY_SMS') return { status: 'NOT_DISPATCHED', operationId: claim.operationId, reason: 'DEPENDENCY_UNAVAILABLE' };

    const operationId = claim.operationId;
    const recipient = claim.smsRecipient;
    if (recipient === null || claim.providerProfileRef.length === 0) {
      return this.finalize(input.trusted, claim.ownerToken, claim.ownerVersion, operationId, permit,
        { status: 'FAILED', resultCode: 'NOT_SENT' }, { status: 'FAILED', operationId, resultCode: 'NOT_SENT' });
    }

    const authorized = await this.authorizeOperation.execute(input.trusted, { operationId,
      ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion });
    if (authorized.status !== 'AUTHORIZED')
      return { status: 'NOT_DISPATCHED', operationId, reason: authorized.status === 'NOT_AUTHORIZED'
        ? `NOT_AUTHORIZED:${authorized.reason}` : authorized.status };

    // Limited in-memory retry; only proven transient no-accept; never blind.
    let result: SmsSendResult;
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try { result = await this.sms.send({ recipient, senderProfileRef: claim.providerProfileRef, body: input.body }); }
      catch { result = { status: 'UNKNOWN' }; }
      if (result.status !== 'REJECTED_TRANSIENT_NO_ACCEPT' || attempt >= RELAY_MAX_ATTEMPTS) break;
      await this.sleep(RELAY_RETRY_DELAYS_MS[attempt - 1] ?? 3_000);
    }

    const outcome: OperationOutcomeInput =
      result.status === 'ACCEPTED' ? { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' }
        : result.status === 'UNKNOWN' ? { status: 'UNCERTAIN' }
          : { status: 'FAILED', resultCode: result.status === 'REJECTED_PERMANENT_NO_ACCEPT' ? 'REJECTED_NO_EFFECT' : 'NOT_SENT' };
    const dispatchResult: DispatchRelayResult =
      result.status === 'ACCEPTED' ? { status: 'COMPLETED', operationId }
        : result.status === 'UNKNOWN' ? { status: 'UNCERTAIN', operationId }
          : { status: 'FAILED', operationId, resultCode: result.status === 'REJECTED_PERMANENT_NO_ACCEPT' ? 'REJECTED_NO_EFFECT' : 'NOT_SENT' };
    return this.finalize(input.trusted, claim.ownerToken, authorized.ownerVersion, operationId, permit, outcome, dispatchResult);
  }

  private async finalize(trusted: TrustedOperationContext, ownerToken: string, ownerVersion: string,
    operationId: string, permit: EncryptionPermit, outcome: OperationOutcomeInput,
    result: DispatchRelayResult): Promise<DispatchRelayResult> {
    const applied = await this.finalizeOperation.execute(trusted, { operationId, ownerToken, ownerVersion, outcome }, permit);
    if (applied.status === 'OWNER_MISMATCH') return { status: 'NOT_DISPATCHED', operationId, reason: 'OWNER_MISMATCH' };
    if (applied.status === 'INVALID_TRANSITION') return { status: 'NOT_DISPATCHED', operationId, reason: 'INVALID_TRANSITION' };
    if (applied.status === 'EXPIRED') return { status: 'NOT_DISPATCHED', operationId, reason: 'EXPIRED' };
    if (applied.status === 'DEPENDENCY_UNAVAILABLE') return { status: 'NOT_DISPATCHED', operationId, reason: 'DEPENDENCY_UNAVAILABLE' };
    return result;
  }
}
