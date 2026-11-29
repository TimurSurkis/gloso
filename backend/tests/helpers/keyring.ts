import { randomBytes, randomUUID } from 'node:crypto';
import { keyFamilies, KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import type { KeyFamily } from '../../src/infrastructure/keyring.js';
import type { EncryptionPermit } from '../../src/modules/audit/application/ports.js';
import { AuditError } from '../../src/modules/audit/domain/audit.js';

export function keyringConfig() {
  return Object.fromEntries(keyFamilies.map((family) => [family, { write_key_id: 'current',
    keys: [{ id: 'current', secret_hex: randomBytes(32).toString('hex') }] }])) as Record<KeyFamily,
      { write_key_id: string; keys: { id: string; secret_hex: string }[] }>;
}

export function auditFixture(now = new Date('2026-11-29T12:01:00Z')) {
  const config = keyringConfig();
  const keys = KeyringSnapshot.parse(JSON.stringify(config));
  const hourStart = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
  const metadata = { auditId: randomUUID(), tenantId: randomUUID(), hourStart,
    expiresAt: new Date(hourStart.getTime() + 720 * 3_600_000), revision: 0n };
  return { config, keys, now, metadata };
}

/** Explicit unit-test substitute, not a production budget issuer. */
export function testPermit(keyId = 'current', count = 1): EncryptionPermit {
  let remaining = count;
  return { keyId, consume() { if (remaining < 1) throw new AuditError('AUDIT_BUDGET_UNAVAILABLE'); remaining -= 1; } };
}
