export type AuditOutcome = 'BOOKING_CREATED' | 'RELAY_SENT' | 'ERROR';

export interface AuditPayload {
  readonly chargedMinutes: number | null;
  readonly outcome: AuditOutcome | null;
}

export interface AuditMetadata {
  readonly auditId: string;
  readonly tenantId: string;
  readonly hourStart: Date;
  readonly expiresAt: Date;
  readonly revision: bigint;
}

export interface EncryptedAudit extends AuditMetadata {
  readonly formatVersion: number;
  readonly keyId: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly authTag: Uint8Array;
}

export class AuditError extends Error {
  constructor(readonly code: 'AUDIT_INVALID' | 'AUDIT_UNVERIFIABLE' | 'AUDIT_EXPIRED'
    | 'AUDIT_ENCRYPTION_FAILED' | 'AUDIT_BUDGET_UNAVAILABLE' | 'KEY_CONFIGURATION_INVALID') {
    super(code);
    this.name = 'AuditError';
  }
}
