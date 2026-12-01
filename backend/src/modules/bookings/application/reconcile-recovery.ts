import type { EncryptionPermit } from '../../audit/application/ports.js';
import type { RecoveryErrorCode, RecoveryObservation, RecoveryOutcome, RecoveryResolved } from '../domain/recovery.js';
import { RecoveryError } from '../domain/recovery.js';
import type { CheckRecovery, RecoveryRepository, ResolveRecovery } from './recover-booking.js';
import type { RecoveryUnfinished } from './recover-booking.js';

/**
 * Read-only automatic reconciliation after UNKNOWN (spec-booking-recovery
 * R-03 §9, G-11/G-12). This is a scheduler over the existing one-shot
 * `check` + `resolve` use cases, never a second dispatcher:
 *
 *   - After a proven-safe `UNKNOWN` on the single mutating call, up to three
 *     read-only checks are made in memory: immediately, then +1s, +3s.
 *   - After a restart, exactly one pass is made over unexpired unfinished
 *     operations; a BUSY operation with a still-live lease is scheduled at the
 *     lease end instead of having its rights cancelled prematurely.
 *   - Only sufficient evidence from the same rule table is applied
 *     automatically; NOT_FOUND / MISMATCH / UNAVAILABLE keep the gate and
 *     rely on the already-recorded technical signal, never infinite polling.
 *   - No Calendar `createEvent` is ever issued here; no PII is read or stored;
 *     concurrent checkers may duplicate GETs but version checks reject stale
 *     observations. Every failure is swallowed into a STOPPED result.
 */

/** Cumulative in-memory offsets (ms) for the post-UNKNOWN safe reads: 0/+1s/+3s. */
export const UNKNOWN_RECONCILE_DELAYS_MS: readonly number[] = [0, 1_000, 3_000];

export type ReconcileSkipReason = 'NOT_REQUIRED' | 'NO_GATE' | 'NO_OPERATION';

export type ReconcileAttempt =
  | { readonly status: 'SKIPPED'; readonly reason: ReconcileSkipReason }
  /** A safe read happened but the observation is not sufficient evidence. */
  | { readonly status: 'INSUFFICIENT'; readonly observation: RecoveryObservation }
  /** Sufficient evidence was applied automatically. */
  | { readonly status: 'RESOLVED'; readonly resolved: RecoveryResolved;
      readonly outcome: RecoveryOutcome }
  /** Nothing more to do; stale observation / version conflict / dependency. */
  | { readonly status: 'STOPPED'; readonly code: RecoveryErrorCode };

/** Re-exported for callers constructing schedulers. */
export type { RecoveryUnfinished } from './recover-booking.js';

export type PermitProvider = () => Promise<EncryptionPermit>;
export type Sleep = (ms: number) => Promise<void>;

const realSleep: Sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref();
});

export class ReconcileRecovery {
  constructor(
    private readonly check: CheckRecovery,
    private readonly resolve: ResolveRecovery,
    private readonly repository: RecoveryRepository,
    private readonly permitProvider: PermitProvider,
    private readonly sleep: Sleep = realSleep,
  ) {}

  /**
   * One safe read plus automatic resolution if the evidence is sufficient.
   * Never rejects; never inserts; never mutates beyond the common resolver.
   */
  async attemptOnce(tenantId: string, operationId: string | null): Promise<ReconcileAttempt> {
    const gate = await this.repository.currentGate(tenantId).catch(() => null);
    if (gate === null) return { status: 'SKIPPED', reason: 'NO_GATE' };
    if (gate.state === 'IDLE') return { status: 'SKIPPED', reason: 'NOT_REQUIRED' };
    const id = gate.operationId ?? operationId;
    if (id === null) return { status: 'SKIPPED', reason: 'NO_OPERATION' };

    try {
      const checked = await this.check.execute(tenantId, { owner_version: gate.ownerVersion, operation_id: id });
      if (checked.status === 'NOT_REQUIRED') return { status: 'SKIPPED', reason: 'NOT_REQUIRED' };
      const evidence = checked.check;
      if (evidence.eligibleOutcome === null) return { status: 'INSUFFICIENT', observation: evidence.observation };
      const permit = await this.permitProvider();
      const resolved = await this.resolve.execute(tenantId, { owner_version: checked.gate.ownerVersion,
        operation_id: id, check_id: evidence.checkId, outcome: evidence.eligibleOutcome }, permit);
      return { status: 'RESOLVED', resolved, outcome: evidence.eligibleOutcome };
    } catch (error: unknown) {
      if (error instanceof RecoveryError) return { status: 'STOPPED', code: error.code };
      return { status: 'STOPPED', code: 'DEPENDENCY_UNAVAILABLE' };
    }
  }

  /**
   * Post-UNKNOWN in-memory reconciliation: up to three safe reads, immediate
   * then +1s/+3s. Stops early once resolved, once nothing is required, or on
   * a terminal refusal. The returned promise never rejects.
   */
  async afterUnknown(tenantId: string, operationId: string | null,
    delaysMs: readonly number[] = UNKNOWN_RECONCILE_DELAYS_MS): Promise<readonly ReconcileAttempt[]> {
    const results: ReconcileAttempt[] = [];
    let previous = 0;
    try {
      for (const delay of delaysMs) {
        await this.sleep(Math.max(0, delay - previous));
        previous = delay;
        const attempt = await this.attemptOnce(tenantId, operationId);
        results.push(attempt);
        // Only insufficient evidence justifies the next scheduled safe read;
        // anything else is terminal for this in-memory sequence.
        if (attempt.status !== 'INSUFFICIENT') break;
      }
    } catch { /* reconciliation must never reject */ }
    return results;
  }

  /**
   * One pass after restart over unexpired unfinished operations. A BUSY gate
   * with a still-live lease is not cancelled; its check is scheduled at the
   * lease end (in memory, bounded). No periodic re-polling is started.
   */
  async restartPass(): Promise<readonly ReconcileAttempt[]> {
    let unfinished: readonly RecoveryUnfinished[];
    try { unfinished = await this.repository.listUnfinished(); } catch { return []; }
    const results: ReconcileAttempt[] = [];
    for (const operation of unfinished) {
      const leaseMs = operation.gateState === 'BUSY' && operation.leaseUntil !== null
        ? Date.parse(operation.leaseUntil) - Date.now() : 0;
      if (Number.isFinite(leaseMs) && leaseMs > 0) {
        // Schedule once at lease end; never cancel rights prematurely.
        void (async () => {
          try { await this.sleep(leaseMs); await this.attemptOnce(operation.tenantId, operation.operationId); }
          catch { /* reconciliation must never reject */ }
        })();
        continue;
      }
      results.push(await this.attemptOnce(operation.tenantId, operation.operationId));
    }
    return results;
  }
}
