import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { AuditCodec, EncryptionPermit } from '../modules/audit/application/ports.js';
import { AuditError } from '../modules/audit/domain/audit.js';
import type { AuditMetadata, AuditPayload, EncryptedAudit } from '../modules/audit/domain/audit.js';
import { keyIdSchema } from './keyring.js';
import type { KeyringSnapshot } from './keyring.js';

const maxRevision = 9_223_372_036_854_775_807n;
const hour = 3_600_000;
const retention = 720 * hour;
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const instant = z.date().refine((d) => Number.isFinite(d.getTime()) && d.getUTCFullYear() >= 1 && d.getUTCFullYear() <= 9999);
const metadataShape = { auditId: uuid, tenantId: uuid, hourStart: instant, expiresAt: instant,
  revision: z.bigint().min(0n).max(maxRevision) };
const metadataSchema = z.object(metadataShape).strict();
const bytes = (size: number) => z.instanceof(Uint8Array).refine((b) => b.byteLength === size);
const recordSchema = z.object({ ...metadataShape, formatVersion: z.literal(1), keyId: keyIdSchema,
  nonce: bytes(12), ciphertext: bytes(6), authTag: bytes(16) }).strict();
const payloadSchema = z.object({ chargedMinutes: z.number().int().min(0).max(2_147_483_647).nullable(),
  outcome: z.enum(['BOOKING_CREATED', 'RELAY_SENT', 'ERROR']).nullable() }).strict();
const outcomes = [null, 'BOOKING_CREATED', 'RELAY_SENT', 'ERROR'] as const;

function checkTime(metadata: AuditMetadata, now: Date) {
  if (!Number.isFinite(now.getTime()) || metadata.hourStart.getTime() % hour !== 0
    || metadata.expiresAt.getTime() - metadata.hourStart.getTime() !== retention) throw new Error();
  if (metadata.expiresAt.getTime() <= now.getTime()) throw new AuditError('AUDIT_EXPIRED');
}

function aad(row: EncryptedAudit | (AuditMetadata & { keyId: string; formatVersion: number })): Buffer {
  const canonical = (date: Date) => date.toISOString().replace('.000Z', 'Z');
  return Buffer.from(JSON.stringify(['gloso:audit:v1', row.auditId, row.tenantId, canonical(row.hourStart),
    canonical(row.expiresAt), row.formatVersion, row.keyId, row.revision.toString()]), 'utf8');
}

/** Fixed 6-byte R-06 projection only, not general-purpose JSON encryption.
 * Inputs/time must come from a trusted coordinator, not directly from HTTP.
 */
export class AesGcmAuditCodec implements AuditCodec {
  constructor(private readonly keys: KeyringSnapshot) {}

  encrypt(metadata: AuditMetadata, payload: AuditPayload, permit: EncryptionPermit, now: Date): EncryptedAudit {
    let plain: Buffer | undefined;
    try {
      const header = metadataSchema.parse(metadata);
      const value = payloadSchema.parse(payload);
      checkTime(header, now);
      const keyId = this.keys.writerId('audit');
      if (permit.keyId !== keyId) throw new AuditError('AUDIT_BUDGET_UNAVAILABLE');
      const key = this.keys.key('audit', keyId);
      permit.consume(); // Before RNG/cipher; no refund after failure/rollback.
      const row = { ...header, hourStart: new Date(header.hourStart), expiresAt: new Date(header.expiresAt), keyId, formatVersion: 1 };
      const nonce = randomBytes(12);
      plain = Buffer.alloc(6);
      plain[0] = 1;
      plain.writeInt32BE(value.chargedMinutes ?? -1, 1);
      plain[5] = outcomes.indexOf(value.outcome);
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
      cipher.setAAD(aad(row));
      const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Object.freeze({ ...row, nonce, ciphertext, authTag: cipher.getAuthTag() });
    } catch (error: unknown) {
      if (error instanceof AuditError) throw error;
      throw new AuditError('AUDIT_ENCRYPTION_FAILED');
    } finally { plain?.fill(0); }
  }

  decrypt(record: EncryptedAudit, now: Date): AuditPayload {
    let partial: Buffer | undefined;
    let tail: Buffer | undefined;
    let plain: Buffer | undefined;
    try {
      const row = recordSchema.parse(record);
      checkTime(row, now); // Expired rows never cause key lookup/decrypt.
      const decipher = createDecipheriv('aes-256-gcm', this.keys.key('audit', row.keyId), Buffer.from(row.nonce), { authTagLength: 16 });
      decipher.setAAD(aad(row));
      decipher.setAuthTag(Buffer.from(row.authTag));
      partial = decipher.update(Buffer.from(row.ciphertext));
      tail = decipher.final(); // No plaintext decode/return before auth succeeds.
      plain = Buffer.concat([partial, tail]);
      if (plain.length !== 6 || plain[0] !== 1) throw new Error();
      const chargedMinutes = plain.readInt32BE(1);
      const outcome = outcomes[plain[5]!];
      if (chargedMinutes < -1 || outcome === undefined) throw new Error();
      return Object.freeze({ chargedMinutes: chargedMinutes === -1 ? null : chargedMinutes, outcome });
    } catch (error: unknown) {
      if (error instanceof AuditError && error.code === 'AUDIT_EXPIRED') throw error;
      throw new AuditError('AUDIT_UNVERIFIABLE');
    } finally { partial?.fill(0); tail?.fill(0); plain?.fill(0); }
  }

  /** Codec-level rewrap only: persistence still requires tenant locks/revision
   * CAS in its enclosing transaction. It must never trigger a provider action.
   */
  rewrap(record: EncryptedAudit, permit: EncryptionPermit, now: Date): EncryptedAudit {
    const payload = this.decrypt(record, now);
    if (record.keyId === this.keys.writerId('audit')) return record;
    if (record.revision === maxRevision) throw new AuditError('AUDIT_INVALID');
    return this.encrypt({ auditId: record.auditId, tenantId: record.tenantId, hourStart: record.hourStart,
      expiresAt: record.expiresAt, revision: record.revision + 1n }, payload, permit, now);
  }
}
