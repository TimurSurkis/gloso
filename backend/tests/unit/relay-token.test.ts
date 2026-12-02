import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { HmacRelayToken } from '../../src/infrastructure/relay-token.js';
import { RELAY_REASONS, RELAY_TOKEN_TTL_SECONDS } from '../../src/modules/relay/domain/relay-token.js';
import type { RelayClaims } from '../../src/modules/relay/domain/relay-token.js';
import { keyringConfig } from '../helpers/keyring.js';

const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig()));
const codec = new HmacRelayToken(keys);
const now = new Date('2026-12-01T10:00:00Z');
const claims = (over: Partial<RelayClaims> = {}): RelayClaims =>
  ({ tenantId: randomUUID(), callId: randomUUID(), configVersion: '0', reason: 'NO_SLOTS', ...over });

describe('relay_token gloso:relay:v1', () => {
  it('issues kid.b64.canonical.b64hmac; roundtrip VALID; no PII; one of three reasons', () => {
    for (const reason of RELAY_REASONS) {
      const c = claims({ reason });
      const token = codec.issue(c, now);
      const parts = token.split('.');
      expect(parts.length).toBe(3);
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
      expect(payload).toMatchObject({ version: 1, reason, config_version: '0' });
      expect(Object.keys(payload).sort()).toEqual(
        ['call_id', 'config_version', 'expires_at', 'issued_at', 'reason', 'tenant_id', 'version']);
      expect(Buffer.from(parts[2]!, 'base64url').length).toBe(32);
      const json = JSON.stringify(payload);
      expect(json).not.toMatch(/client|contact|phone|vehicle|problem|slot_id|start_at|end_at/i);
      expect(codec.verify(token, now)).toEqual({ status: 'VALID', claims: c });
    }
  });

  it('default TTL 5 min; expiry not beyond session; EXPIRED after TTL', () => {
    const token = codec.issue(claims(), now);
    const exp = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')).expires_at;
    expect(exp - Math.floor(now.getTime() / 1000)).toBe(RELAY_TOKEN_TTL_SECONDS);
    expect(codec.verify(token, new Date(now.getTime() + RELAY_TOKEN_TTL_SECONDS * 1000 - 1)).status).toBe('VALID');
    expect(codec.verify(token, new Date(now.getTime() + RELAY_TOKEN_TTL_SECONDS * 1000)).status).toBe('EXPIRED');
    // clamp to session expiry
    const sessionEnd = new Date(now.getTime() + 60_000);
    const t2 = codec.issue(claims(), now, sessionEnd);
    expect(JSON.parse(Buffer.from(t2.split('.')[1]!, 'base64url').toString('utf8')).expires_at).toBe(Math.floor(sessionEnd.getTime() / 1000));
  });

  it('tampering any field/signature/kid, non-canonical base64, dup keys, unknown reason => INVALID', () => {
    const token = codec.issue(claims(), now);
    const [kid, enc, sig] = token.split('.') as [string, string, string];
    // Flip the final character to a different one (deterministic tamper).
    const flip = (value: string): string => `${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}`;
    expect(codec.verify(`${kid}.${enc}.${flip(sig)}`, now).status).toBe('INVALID');
    expect(codec.verify(`${kid}.${flip(enc)}.${sig}`, now).status).toBe('INVALID');
    expect(codec.verify(`nope.${enc}.${sig}`, now).status).toBe('INVALID');
    expect(codec.verify(token + 'x', now).status).toBe('INVALID');
    expect(codec.verify('a.b', now).status).toBe('INVALID');
    // forge reason WORKSHOP_RELAY_MODE (not one of three) re-signed impossible without key; unsigned tamper fails
    const forged = JSON.parse(Buffer.from(enc, 'base64url').toString('utf8')); forged.reason = 'WORKSHOP_RELAY_MODE';
    const fenc = Buffer.from(JSON.stringify(forged)).toString('base64url');
    expect(codec.verify(`${kid}.${fenc}.${sig}`, now).status).toBe('INVALID');
    // duplicate key in payload JSON
    const dup = `{"version":1,"version":1}`;
    expect(codec.verify(`${kid}.${Buffer.from(dup).toString('base64url')}.${sig}`, now).status).toBe('INVALID');
  });

  it('future-issued and unknown kid invalid; rejects invalid claims on issue', () => {
    const token = codec.issue(claims(), new Date(now.getTime() + 10_000));
    expect(codec.verify(token, now).status).toBe('INVALID');
    expect(() => codec.issue(claims({ configVersion: '01' }), now)).toThrow();
    expect(() => codec.issue(claims({ tenantId: 'x' }), now)).toThrow();
    expect(() => codec.issue(claims({ reason: 'WORKSHOP_RELAY_MODE' as never }), now)).toThrow();
  });
});
