import type { CallLifecycleBinding, CallState } from './lifecycle.js';

/**
 * Internal admission contract (R-01 §4). The adapter must prove authenticity,
 * freshness and a trusted technical identity before calling this use case; a
 * signature alone does not make an old provider call fresh. No phone number,
 * transcript or visit content belongs here — only a provider profile name and
 * an opaque technical incoming identity used to derive the admission HMAC.
 */

export type AdmissionAiState = CallState['aiState'];

/** `TENANT_UNAVAILABLE`/`TENANT_OFFBOARDING` are safe refusals without a
 * durable row; every other reason is a policy refusal that is persisted as a
 * `REJECTED` session so a later retry/activation cannot turn the same
 * physical call into an admission. */
export type AdmissionRejectionReason =
  | 'TENANT_UNAVAILABLE'
  | 'TENANT_OFFBOARDING'
  | 'CONFIGURATION_INCOMPLETE'
  | 'ADMIN_PAUSED'
  | 'PILOT_NOT_ACTIVATED'
  | 'PILOT_EXPIRED'
  | 'MINUTES_EXHAUSTED'
  | 'AI_BUSY'
  | 'CALL_RECOVERY_REQUIRED'
  | 'USAGE_UNRESOLVED';

export interface TrustedAdmission {
  readonly tenantId: string;
  readonly providerProfileRef: string;
  readonly providerIncomingIdentity: string;
  readonly source?: VerifiedAdmissionSource;
}

export interface VerifiedAdmissionSource {
  readonly binding: Omit<CallLifecycleBinding, 'aiRef'> & { readonly aiRef: string | null };
  readonly occurredAt: Date;
  readonly voiceRuntime?: 'sip' | 'media-streams';
  /** Configured destination used to resolve the tenant; rechecked under its lock. */
  readonly expectedVoiceNumber?: string;
}

export function assertFreshAdmission(occurredAt: Date, now: Date): void {
  const age = now.getTime() - occurredAt.getTime();
  if (!Number.isFinite(age) || age < 0 || age > 5 * 60_000) throw new AdmissionError('ADMISSION_STALE');
}

export type AdmissionResult =
  | { readonly status: 'ADMITTED'; readonly callId: string; readonly startOwnerToken: string;
      readonly expiresAt: Date; readonly aiDeadlineAt: Date; readonly maxAiSeconds: number }
  | { readonly status: 'ADMISSION_REPLAY'; readonly callId: string;
      readonly aiState: AdmissionAiState; readonly expiresAt: Date }
  | { readonly status: 'REJECTED'; readonly reason: AdmissionRejectionReason; readonly callId: string | null }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };

export class AdmissionError extends Error {
  constructor(readonly code: 'ADMISSION_INVALID' | 'ADMISSION_FAILED' | 'ADMISSION_STALE') {
    super(code); this.name = 'AdmissionError';
  }
}
