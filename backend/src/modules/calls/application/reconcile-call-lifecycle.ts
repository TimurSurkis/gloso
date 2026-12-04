import type { EncryptionPermit } from '../../audit/application/ports.js';
import type { ApplyAiFacts, TrustedCallIdentity } from './apply-ai-facts.js';
import type { CallLifecycleBinding } from '../domain/lifecycle.js';

export type CallLifecycleObservation =
  | { readonly state: 'ACTIVE' | 'UNKNOWN' }
  | { readonly state: 'ENDED'; readonly presence: 'UNKNOWN' | 'NOT_CONNECTED'; readonly endedAt: Date | null }
  | { readonly state: 'ENDED'; readonly presence: 'CONNECTED'; readonly startedAt: Date;
      readonly endedAt: Date | null; readonly aiSeconds: number | null };

export interface CallLifecyclePort {
  inspect(binding: CallLifecycleBinding): Promise<CallLifecycleObservation>;
}

export interface CallLifecycleCandidate extends TrustedCallIdentity {
  readonly binding: CallLifecycleBinding;
  readonly expiresAt: Date;
  readonly needsEndConfirmation: boolean;
}

export interface CallLifecycleCandidates {
  list(after: string | null, limit: number): Promise<readonly CallLifecycleCandidate[]>;
}

/** Re-read metadata only. The original binding is checked again inside the
 * lifecycle transaction; neither this scan nor a timeout can start AI. */
export class ReconcileCallLifecycle {
  private cursor: string | null = null;

  constructor(private readonly candidates: CallLifecycleCandidates, private readonly provider: CallLifecyclePort,
    private readonly apply: ApplyAiFacts, private readonly reserve: () => Promise<EncryptionPermit>,
    private readonly batchSize = 10) {}

  async runOnce(): Promise<void> {
    const candidates = await this.candidates.list(this.cursor, this.batchSize);
    for (const candidate of candidates) {
      try { await this.reconcile(candidate); }
      finally { this.cursor = candidate.callId; }
    }
    if (candidates.length < this.batchSize) this.cursor = null;
  }

  private async reconcile({ tenantId, callId, binding, expiresAt, needsEndConfirmation }: CallLifecycleCandidate): Promise<void> {
    if (expiresAt.getTime() <= Date.now()) return;
    const observation = await this.provider.inspect(binding);
    if (observation.state === 'UNKNOWN' && needsEndConfirmation) {
      await this.apply.execute({ tenantId, callId }, { type: 'END_UNCONFIRMED' }, await this.reserve(), binding);
    } else if (observation.state === 'ENDED') {
      const { state: _state, ...evidence } = observation;
      await this.apply.execute({ tenantId, callId }, { type: 'ENDED', ...evidence }, await this.reserve(), binding);
    }
  }
}
