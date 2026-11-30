import { createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { HmacSlotToken } from '../../src/infrastructure/slot-token.js';
import { SLOT_TOKEN_TTL_SECONDS, SlotTokenError, slotClaimsMatch } from '../../src/modules/scheduling/domain/slot-token.js';
import type { SlotClaims } from '../../src/modules/scheduling/domain/slot-token.js';
import { keyringConfig } from '../helpers/keyring.js';

function fixture() {
  const config = keyringConfig();
  return { config, codec: new HmacSlotToken(KeyringSnapshot.parse(JSON.stringify(config))) };
}
const claims: SlotClaims = { tenantId: randomUUID(), callId: randomUUID(), serviceId: randomUUID(),
  startAt: new Date('2026-12-01T09:00:00.000Z'), endAt: new Date('2026-12-01T10:00:00.000Z'), configVersion: '7' };
const now = new Date('2026-11-30T10:00:00.000Z');

describe('HmacSlotToken: stateless signed slot link', () => {
  it('issues and verifies exact tenant/call/service/time/config context', () => {
    const { codec } = fixture();
    const token = codec.issue(claims, now);
    expect(token.split('.')).toHaveLength(3);
    const result = codec.verify(token, now);
    expect(result.status).toBe('VALID');
    if (result.status !== 'VALID') throw new Error('expected valid');
    expect(result.claims).toEqual(claims);
    expect(slotClaimsMatch(result.claims, claims)).toBe(true);
    expect(slotClaimsMatch(result.claims, { ...claims, configVersion: '8' })).toBe(false);
    expect(slotClaimsMatch(result.claims, { ...claims, startAt: new Date(claims.startAt.getTime() + 60_000) })).toBe(false);
  });

  it('expires after the engineering TTL and never silently accepts an expired link as new', () => {
    const { codec } = fixture();
    const token = codec.issue(claims, now);
    expect(codec.verify(token, new Date(now.getTime() + (SLOT_TOKEN_TTL_SECONDS - 1) * 1000)).status).toBe('VALID');
    const expired = codec.verify(token, new Date(now.getTime() + SLOT_TOKEN_TTL_SECONDS * 1000));
    expect(expired.status).toBe('EXPIRED');
    if (expired.status !== 'EXPIRED') throw new Error('expected expired');
    expect(expired.claims).toEqual(claims);
    expect(codec.verify(token, new Date(now.getTime() - 1000))).toEqual({ status: 'INVALID' }); // issued in the future
  });

  it('rejects tampered signature, unknown key id and modified payload', () => {
    const { codec } = fixture();
    const token = codec.issue(claims, now);
    const [id, encoded, signature] = token.split('.') as [string, string, string];
    const last = signature.at(-1) === 'A' ? 'B' : 'A';
    expect(codec.verify(`${id}.${encoded}.${signature.slice(0, -1)}${last}`, now)).toEqual({ status: 'INVALID' });
    expect(codec.verify(`other.${encoded}.${signature}`, now)).toEqual({ status: 'INVALID' });
    const changed = encoded.startsWith('A') ? `B${encoded.slice(1)}` : `A${encoded.slice(1)}`;
    expect(codec.verify(`${id}.${changed}.${signature}`, now)).toEqual({ status: 'INVALID' });
    for (const value of ['', 'a.b', 'a.b.c', `${id}.${encoded}`, `${id}.!!!.${signature}`]) {
      expect(codec.verify(value, now)).toEqual({ status: 'INVALID' });
    }
  });

  it('rejects a correctly signed but non-canonical JSON payload', () => {
    const { config, codec } = fixture();
    const secret = config.slot.keys[0]!.secret_hex;
    const seconds = Math.floor(now.getTime() / 1000);
    // Insertion order intentionally differs from the canonical sorted order.
    const json = JSON.stringify({ version: 1, tenant_id: claims.tenantId, call_id: claims.callId,
      service_id: claims.serviceId, start_at: claims.startAt.getTime() / 1000, end_at: claims.endAt.getTime() / 1000,
      config_version: claims.configVersion, issued_at: seconds, expires_at: seconds + SLOT_TOKEN_TTL_SECONDS });
    const encoded = Buffer.from(json).toString('base64url');
    const signature = createHmac('sha256', Buffer.from(secret, 'hex'))
      .update(`gloso:slot:v1:current.${encoded}`, 'utf8').digest('base64url');
    expect(codec.verify(`current.${encoded}.${signature}`, now)).toEqual({ status: 'INVALID' });
  });

  it('rejects claims outside the closed shape (UUID, decimal bigint, second-aligned start/end)', () => {
    const { codec } = fixture();
    const invalid: SlotClaims[] = [
      { ...claims, tenantId: 'not-a-uuid' },
      { ...claims, endAt: claims.startAt },
      { ...claims, configVersion: '9223372036854775808' },
      { ...claims, configVersion: '01' },
      { ...claims, startAt: new Date(claims.startAt.getTime() + 500) },
    ];
    for (const value of invalid) {
      expect(() => codec.issue(value, now)).toThrow(SlotTokenError);
      try { codec.issue(value, now); } catch (error: unknown) {
        expect(error).toMatchObject({ code: 'INVALID_SLOT_CLAIMS' });
      }
    }
  });

  it('carries only ids/version/instants; no phone, name or problem text', () => {
    const { codec } = fixture();
    const token = codec.issue(claims, now);
    const decoded = Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8');
    const payload = JSON.parse(decoded) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['call_id', 'config_version', 'end_at', 'expires_at', 'issued_at',
      'service_id', 'start_at', 'tenant_id', 'version']);
    for (const field of ['phone', 'name', 'problem', 'vehicle', 'description']) expect(decoded).not.toContain(field);
  });
});
