import type { AuditMetadata, AuditPayload, EncryptedAudit } from '../domain/audit.js';

/** Pre-reserved and committed before a tenant transaction. consume() is local,
 * synchronous, one-way; it must never reserve via SQL or return quota on abort.
 */
export interface EncryptionPermit {
  readonly keyId: string;
  consume(): void;
}

export interface AuditCodec {
  encrypt(metadata: AuditMetadata, payload: AuditPayload, permit: EncryptionPermit, now: Date): EncryptedAudit;
  decrypt(record: EncryptedAudit, now: Date): AuditPayload;
}
