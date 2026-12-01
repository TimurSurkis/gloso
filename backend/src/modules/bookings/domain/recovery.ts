/**
 * Evidence-based booking recovery (spec-booking-recovery R-03 §8–§10).
 *
 * This module owns the closed vocabulary and the sufficiency rules only. It
 * never reads Calendar, never resets a gate by itself and never accepts an
 * administrator-supplied boolean as proof. `check` observes; `resolve` may act
 * only on a one-shot, server-recorded, still-valid observation whose evidence
 * source and dispatch shape match the movement being confirmed.
 */

export type RecoveryGateState = 'IDLE' | 'BUSY' | 'RECOVERY_REQUIRED';

export type RecoveryObservation = 'MATCHED' | 'NEVER_AUTHORIZED' | 'TERMINAL_NO_CREATE'
  | 'NOT_FOUND' | 'MISMATCH' | 'UNAVAILABLE';

export type RecoveryEvidenceSource = 'EVENT_READ' | 'DISPATCH_REVOKED' | 'DISPATCH_RESPONSE'
  | 'MOCK_TERMINAL';

export type RecoveryOutcome = 'CONFIRMED_CREATED' | 'CONFIRMED_NOT_CREATED';

export type RecoveryErrorCode = 'INVALID_REQUEST' | 'TENANT_NOT_FOUND' | 'DEPENDENCY_UNAVAILABLE'
  | 'RECOVERY_VERSION_CONFLICT' | 'RECOVERY_REFERENCES_EXPIRED' | 'OPERATION_IN_PROGRESS'
  | 'RECOVERY_EVIDENCE_REQUIRED' | 'RECOVERY_CHECK_EXPIRED';

export interface RecoveryGateView {
  readonly state: RecoveryGateState;
  readonly ownerVersion: string;
  readonly operationId: string | null;
}

export interface RecoveryCheckView {
  readonly checkId: string;
  readonly observation: RecoveryObservation;
  readonly eligibleOutcome: RecoveryOutcome | null;
  readonly validUntil: string;
}

export type RecoveryCheckResult =
  | { readonly status: 'NOT_REQUIRED'; readonly gate: RecoveryGateView; readonly check: null }
  | { readonly status: 'CHECKED'; readonly gate: RecoveryGateView; readonly check: RecoveryCheckView };

export interface RecoveryResolved {
  readonly status: 'RESOLVED';
  readonly operationId: string;
  readonly outcome: RecoveryOutcome;
  readonly gate: RecoveryGateView;
}

/** Fixed 409 body shape from R-03 §10: a code and the current safe gate only. */
export class RecoveryError extends Error {
  constructor(readonly code: RecoveryErrorCode, readonly gate?: RecoveryGateView) {
    super(code); this.name = 'RecoveryError';
  }
}

/** MATCHED is the only positive observation; the two revoked/terminal proofs are
 * the only negative ones. NOT_FOUND/MISMATCH/UNAVAILABLE never release a gate. */
export function eligibleOutcome(observation: RecoveryObservation): RecoveryOutcome | null {
  if (observation === 'MATCHED') return 'CONFIRMED_CREATED';
  if (observation === 'NEVER_AUTHORIZED' || observation === 'TERMINAL_NO_CREATE')
    return 'CONFIRMED_NOT_CREATED';
  return null;
}

export function evidenceSource(observation: Exclude<RecoveryObservation, 'UNAVAILABLE'>): RecoveryEvidenceSource {
  if (observation === 'MATCHED') return 'EVENT_READ';
  if (observation === 'NEVER_AUTHORIZED') return 'DISPATCH_REVOKED';
  if (observation === 'TERMINAL_NO_CREATE') return 'DISPATCH_RESPONSE';
  return 'EVENT_READ';
}

export interface DispatchShape {
  readonly dispatchState: 'PREPARED' | 'AUTHORIZED';
  readonly dispatchAttempt: number;
  /** True when the previous owner token was revoked by the coordinator. */
  readonly ownerRevoked: boolean;
}

/**
 * A stored row alone is not enough: the evidence source and the dispatch shape
 * of the original operation must agree. MATCHED/TERMINAL_NO_CREATE require the
 * single authorized attempt; NEVER_AUTHORIZED requires a revoked PREPARED/0.
 */
export function sufficientEvidence(observation: RecoveryObservation, source: RecoveryEvidenceSource,
  dispatch: DispatchShape): boolean {
  if (observation === 'MATCHED')
    return (source === 'EVENT_READ' || source === 'DISPATCH_RESPONSE')
      && dispatch.dispatchState === 'AUTHORIZED' && dispatch.dispatchAttempt === 1;
  if (observation === 'TERMINAL_NO_CREATE')
    return (source === 'DISPATCH_RESPONSE' || source === 'MOCK_TERMINAL')
      && dispatch.dispatchState === 'AUTHORIZED' && dispatch.dispatchAttempt === 1;
  if (observation === 'NEVER_AUTHORIZED')
    return source === 'DISPATCH_REVOKED' && dispatch.dispatchState === 'PREPARED'
      && dispatch.dispatchAttempt === 0 && dispatch.ownerRevoked;
  return false;
}
