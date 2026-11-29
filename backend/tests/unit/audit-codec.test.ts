import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import type { AuditPayload, EncryptedAudit } from '../../src/modules/audit/domain/audit.js';
import { auditFixture, testPermit } from '../helpers/keyring.js';

function expectedAad(record: EncryptedAudit) {
  return Buffer.from(JSON.stringify(['gloso:audit:v1', record.auditId, record.tenantId,
    record.hourStart.toISOString().replace('.000Z', 'Z'), record.expiresAt.toISOString().replace('.000Z', 'Z'),
    1, record.keyId, record.revision.toString()]));
}

describe('fixed AES-256-GCM audit projection and canonical AAD', () => {
  it.each([null, 0, 1, 2_147_483_647])('preserves minutes %s and every permitted outcome/null in exactly six bytes', (chargedMinutes) => {
    const { keys, now, metadata } = auditFixture();
    const codec = new AesGcmAuditCodec(keys);
    for (const outcome of [null, 'BOOKING_CREATED', 'RELAY_SENT', 'ERROR'] as const) {
      const payload = { chargedMinutes, outcome };
      const row = codec.encrypt(metadata, payload, testPermit(), now);
      expect([row.nonce.byteLength, row.ciphertext.byteLength, row.authTag.byteLength]).toEqual([12, 6, 16]);
      expect(codec.decrypt(row, now)).toEqual(payload);
      const independent = createDecipheriv('aes-256-gcm', keys.key('audit', 'current'), row.nonce, { authTagLength: 16 });
      independent.setAAD(expectedAad(row)); independent.setAuthTag(row.authTag);
      const plain = Buffer.concat([independent.update(row.ciphertext), independent.final()]);
      expect(plain[0]).toBe(1);
      expect(plain.readInt32BE(1)).toBe(chargedMinutes ?? -1);
      expect(plain[5]).toBe([null, 'BOOKING_CREATED', 'RELAY_SENT', 'ERROR'].indexOf(outcome));
    }
  });

  it('uses decimal bigint revision without precision loss, copies date inputs and emits only allowed columns', () => {
    const { keys, now, metadata } = auditFixture();
    const codec = new AesGcmAuditCodec(keys);
    const row = codec.encrypt({ ...metadata, revision: 9_223_372_036_854_775_807n }, { chargedMinutes: null, outcome: null }, testPermit(), now);
    expect(codec.decrypt(row, now)).toEqual({ chargedMinutes: null, outcome: null });
    expect(Object.keys(row).sort()).toEqual(['auditId', 'tenantId', 'hourStart', 'expiresAt', 'revision', 'formatVersion', 'keyId', 'nonce', 'ciphertext', 'authTag'].sort());
    metadata.hourStart.setTime(0);
    expect(row.hourStart.getTime()).not.toBe(0);
  });

  it.each([
    { chargedMinutes: -1, outcome: null }, { chargedMinutes: 0.1, outcome: null }, { chargedMinutes: 2_147_483_648, outcome: null },
    { chargedMinutes: NaN, outcome: null }, { chargedMinutes: null, outcome: 'FOURTH_STATUS' },
    { chargedMinutes: null, outcome: null, name: 'PII_SENTINEL' },
  ])('rejects invalid/free-form payload %# without crypto/provider error/cause', (payload) => {
    const { keys, now, metadata } = auditFixture();
    const consume = vi.fn();
    expect(() => new AesGcmAuditCodec(keys).encrypt(metadata, payload as AuditPayload, { keyId: 'current', consume }, now))
      .toThrow(/^AUDIT_ENCRYPTION_FAILED$/);
    expect(consume).not.toHaveBeenCalled();
  });

  it('requires pre-reserved current-key allowance and consumes it before another encryption can occur', () => {
    const { keys, now, metadata } = auditFixture();
    const codec = new AesGcmAuditCodec(keys);
    const value = { chargedMinutes: null, outcome: null };
    expect(() => codec.encrypt(metadata, value, testPermit('old'), now)).toThrow(/^AUDIT_BUDGET_UNAVAILABLE$/);
    const permit = testPermit();
    codec.encrypt(metadata, value, permit, now);
    expect(() => codec.encrypt(metadata, value, permit, now)).toThrow(/^AUDIT_BUDGET_UNAVAILABLE$/);
    const a = codec.encrypt(metadata, value, testPermit(), now);
    const b = codec.encrypt(metadata, value, testPermit(), now);
    expect(a.nonce).not.toEqual(b.nonce);
  });

  it.each(['auditId', 'tenantId', 'hourStart', 'expiresAt', 'revision', 'formatVersion', 'keyId', 'nonce', 'ciphertext', 'authTag'] as const)
    ('authenticates/rejects tampered %s without returning plaintext', (field) => {
      const { keys, now, metadata } = auditFixture();
      const codec = new AesGcmAuditCodec(keys);
      const row = codec.encrypt(metadata, { chargedMinutes: 3, outcome: 'BOOKING_CREATED' }, testPermit(), now);
      const corrupt = { ...row };
      if (field === 'auditId' || field === 'tenantId') corrupt[field] = randomUUID();
      else if (field === 'hourStart' || field === 'expiresAt') corrupt[field] = new Date(row[field].getTime() + 3_600_000);
      else if (field === 'revision') corrupt[field] = 1n;
      else if (field === 'formatVersion') corrupt[field] = 2;
      else if (field === 'keyId') corrupt[field] = 'missing';
      else { const changed = Buffer.from(row[field]); changed[0] = changed[0]! ^ 1; corrupt[field] = changed; }
      expect(() => codec.decrypt(corrupt, now)).toThrow(/^AUDIT_UNVERIFIABLE$/);
    });

  it('binds a valid changed hour/expiry pair and a known alternate key ID via AAD', () => {
    const { config, now, metadata } = auditFixture();
    config.audit.keys.push({ id: 'alternate', secret_hex: randomBytes(32).toString('hex') });
    const codec = new AesGcmAuditCodec(KeyringSnapshot.parse(JSON.stringify(config)));
    const row = codec.encrypt(metadata, { chargedMinutes: 0, outcome: null }, testPermit(), now);
    expect(() => codec.decrypt({ ...row, hourStart: new Date(row.hourStart.getTime() + 3_600_000), expiresAt: new Date(row.expiresAt.getTime() + 3_600_000) }, now)).toThrow('AUDIT_UNVERIFIABLE');
    expect(() => codec.decrypt({ ...row, keyId: 'alternate' }, now)).toThrow('AUDIT_UNVERIFIABLE');
  });

  it.each(['nonce', 'ciphertext', 'authTag'] as const)('rejects wrong %s length before key access', (field) => {
    const { keys, now, metadata } = auditFixture();
    const codec = new AesGcmAuditCodec(keys);
    const row = codec.encrypt(metadata, { chargedMinutes: null, outcome: null }, testPermit(), now);
    const key = vi.spyOn(KeyringSnapshot.prototype, 'key');
    expect(() => codec.decrypt({ ...row, [field]: Buffer.alloc(1) }, now)).toThrow('AUDIT_UNVERIFIABLE');
    expect(key).not.toHaveBeenCalled();
    key.mockRestore();
  });

  it('does not decrypt expired rows, including at exact expiry; wrong actual key material fails safely', () => {
    const { config, keys, now, metadata } = auditFixture();
    const codec = new AesGcmAuditCodec(keys);
    const row = codec.encrypt(metadata, { chargedMinutes: null, outcome: null }, testPermit(), now);
    const key = vi.spyOn(KeyringSnapshot.prototype, 'key');
    expect(() => codec.decrypt(row, row.expiresAt)).toThrow(/^AUDIT_EXPIRED$/);
    expect(key).not.toHaveBeenCalled(); key.mockRestore();
    config.audit.keys[0]!.secret_hex = randomBytes(32).toString('hex');
    expect(() => new AesGcmAuditCodec(KeyringSnapshot.parse(JSON.stringify(config))).decrypt(row, now)).toThrow(/^AUDIT_UNVERIFIABLE$/);
  });

  it.each(['version', 'minutes', 'outcome'])('strictly decodes authenticated but invalid plaintext %s', (field) => {
    const { keys, now, metadata } = auditFixture();
    const codec = new AesGcmAuditCodec(keys);
    const row = codec.encrypt(metadata, { chargedMinutes: null, outcome: null }, testPermit(), now);
    const plain = Buffer.from([1, 255, 255, 255, 255, 0]);
    if (field === 'version') plain[0] = 2;
    if (field === 'minutes') plain.writeInt32BE(-2, 1);
    if (field === 'outcome') plain[5] = 4;
    const cipher = createCipheriv('aes-256-gcm', keys.key('audit', 'current'), row.nonce, { authTagLength: 16 });
    cipher.setAAD(expectedAad(row));
    const bad = { ...row, ciphertext: Buffer.concat([cipher.update(plain), cipher.final()]), authTag: cipher.getAuthTag() };
    expect(() => codec.decrypt(bad, now)).toThrow(/^AUDIT_UNVERIFIABLE$/);
  });

  it('rewraps to the new writer without extending retention/changing payload; same-writer no-op consumes nothing', () => {
    const { config, now, metadata } = auditFixture();
    const old = new AesGcmAuditCodec(KeyringSnapshot.parse(JSON.stringify(config)));
    const row = old.encrypt(metadata, { chargedMinutes: 2, outcome: 'RELAY_SENT' }, testPermit(), now);
    config.audit.keys.push({ id: 'next', secret_hex: randomBytes(32).toString('hex') });
    config.audit.write_key_id = 'next';
    const next = new AesGcmAuditCodec(KeyringSnapshot.parse(JSON.stringify(config)));
    const wrapped = next.rewrap(row, testPermit('next'), now);
    expect(wrapped).toMatchObject({ auditId: row.auditId, tenantId: row.tenantId, hourStart: row.hourStart, expiresAt: row.expiresAt, revision: 1n, keyId: 'next' });
    expect(wrapped.nonce).not.toEqual(row.nonce);
    expect(next.decrypt(wrapped, now)).toEqual({ chargedMinutes: 2, outcome: 'RELAY_SENT' });
    expect(next.rewrap(wrapped, testPermit('next', 0), now)).toBe(wrapped);
    const lastRevision = old.encrypt({ ...metadata, revision: 9_223_372_036_854_775_807n }, { chargedMinutes: null, outcome: null }, testPermit(), now);
    expect(() => next.rewrap(lastRevision, testPermit('next'), now)).toThrow(/^AUDIT_INVALID$/);
  });
});
