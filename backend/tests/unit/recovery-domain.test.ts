import { describe, expect, it } from 'vitest';
import { eligibleOutcome, evidenceSource, RecoveryError, sufficientEvidence } from '../../src/modules/bookings/domain/recovery.js';

describe('booking recovery evidence rules (R-03)', () => {
  it('maps only MATCHED to created and revoked/terminal proofs to not-created', () => {
    expect(eligibleOutcome('MATCHED')).toBe('CONFIRMED_CREATED');
    expect(eligibleOutcome('NEVER_AUTHORIZED')).toBe('CONFIRMED_NOT_CREATED');
    expect(eligibleOutcome('TERMINAL_NO_CREATE')).toBe('CONFIRMED_NOT_CREATED');
    for (const observation of ['NOT_FOUND', 'MISMATCH', 'UNAVAILABLE'] as const)
      expect(eligibleOutcome(observation)).toBeNull();
  });

  it('requires the matching dispatch shape for each sufficient observation', () => {
    expect(sufficientEvidence('MATCHED', 'EVENT_READ', { dispatchState: 'AUTHORIZED', dispatchAttempt: 1, ownerRevoked: false })).toBe(true);
    expect(sufficientEvidence('MATCHED', 'EVENT_READ', { dispatchState: 'PREPARED', dispatchAttempt: 0, ownerRevoked: true })).toBe(false);
    expect(sufficientEvidence('TERMINAL_NO_CREATE', 'MOCK_TERMINAL', { dispatchState: 'AUTHORIZED', dispatchAttempt: 1, ownerRevoked: false })).toBe(true);
    expect(sufficientEvidence('TERMINAL_NO_CREATE', 'EVENT_READ', { dispatchState: 'AUTHORIZED', dispatchAttempt: 1, ownerRevoked: false })).toBe(false);
    expect(sufficientEvidence('NEVER_AUTHORIZED', 'DISPATCH_REVOKED', { dispatchState: 'PREPARED', dispatchAttempt: 0, ownerRevoked: true })).toBe(true);
    expect(sufficientEvidence('NEVER_AUTHORIZED', 'DISPATCH_REVOKED', { dispatchState: 'PREPARED', dispatchAttempt: 0, ownerRevoked: false })).toBe(false);
    expect(sufficientEvidence('NEVER_AUTHORIZED', 'DISPATCH_REVOKED', { dispatchState: 'AUTHORIZED', dispatchAttempt: 1, ownerRevoked: true })).toBe(false);
  });

  it('never treats a negative observation as evidence', () => {
    for (const observation of ['NOT_FOUND', 'MISMATCH', 'UNAVAILABLE'] as const)
      expect(sufficientEvidence(observation, 'EVENT_READ', { dispatchState: 'AUTHORIZED', dispatchAttempt: 1, ownerRevoked: false })).toBe(false);
  });

  it('keeps a closed evidence-source vocabulary', () => {
    expect(evidenceSource('MATCHED')).toBe('EVENT_READ');
    expect(evidenceSource('NEVER_AUTHORIZED')).toBe('DISPATCH_REVOKED');
    expect(evidenceSource('TERMINAL_NO_CREATE')).toBe('DISPATCH_RESPONSE');
    expect(evidenceSource('NOT_FOUND')).toBe('EVENT_READ');
    expect(new RecoveryError('RECOVERY_EVIDENCE_REQUIRED').code).toBe('RECOVERY_EVIDENCE_REQUIRED');
  });
});
