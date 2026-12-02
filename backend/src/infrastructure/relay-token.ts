import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { keyIdSchema } from './keyring.js';
import type { KeyringSnapshot } from './keyring.js';
import { RELAY_REASONS, RELAY_TOKEN_TTL_SECONDS, RELAY_TOKEN_VERSION, RelayTokenError, validRelayClaims } from '../modules/relay/domain/relay-token.js';
import type { RelayClaims, RelayTokenCodec, RelayTokenVerification } from '../modules/relay/domain/relay-token.js';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epoch = z.number().int().min(0).max(253_402_300_799);
const version = z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine((v) => BigInt(v) <= 9_223_372_036_854_775_807n);
const payloadSchema = z.object({
  version: z.literal(RELAY_TOKEN_VERSION),
  tenant_id: uuid,
  call_id: uuid,
  config_version: version,
  reason: z.enum(RELAY_REASONS),
  issued_at: epoch,
  expires_at: epoch,
}).strict();
type Payload = z.infer<typeof payloadSchema>;

const MAX_ENCODED_BYTES = 2048;

/** Canonical fixed-form JSON; key order fixed; no duplicates possible on re-emit. */
function canonical(value: Payload): string {
  return JSON.stringify({
    call_id: value.call_id,
    config_version: value.config_version,
    expires_at: value.expires_at,
    issued_at: value.issued_at,
    reason: value.reason,
    tenant_id: value.tenant_id,
    version: value.version,
  });
}

function decode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
  if (Buffer.byteLength(value, 'utf8') > MAX_ENCODED_BYTES) throw new Error();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error(); // no non-canonical base64url
  return bytes;
}

/** Infrastructure-only codec; domain/HTTP never receive key material. Family `relay`. */
export class HmacRelayToken implements RelayTokenCodec {
  constructor(private readonly keys: KeyringSnapshot) {}

  private mac(id: string, encoded: string): Buffer {
    return createHmac('sha256', this.keys.key('relay', id)).update(`gloso:relay:v1:${id}.${encoded}`, 'utf8').digest();
  }

  issue(claims: RelayClaims, now: Date, maxExpiresAt?: Date): string {
    try {
      if (!validRelayClaims(claims) || !Number.isFinite(now.getTime())) throw new RelayTokenError('INVALID_RELAY_CLAIMS');
      const seconds = Math.floor(now.getTime() / 1000);
      let expiresAt = seconds + RELAY_TOKEN_TTL_SECONDS;
      if (maxExpiresAt !== undefined) {
        if (!Number.isFinite(maxExpiresAt.getTime())) throw new RelayTokenError('INVALID_RELAY_CLAIMS');
        expiresAt = Math.min(expiresAt, Math.floor(maxExpiresAt.getTime() / 1000)); // not beyond session expiry
      }
      const payload = payloadSchema.parse({
        version: RELAY_TOKEN_VERSION,
        tenant_id: claims.tenantId,
        call_id: claims.callId,
        config_version: claims.configVersion,
        reason: claims.reason,
        issued_at: seconds,
        expires_at: expiresAt,
      });
      if (payload.expires_at <= payload.issued_at) throw new RelayTokenError('DEPENDENCY_UNAVAILABLE');
      const id = this.keys.writerId('relay');
      const encoded = Buffer.from(canonical(payload), 'utf8').toString('base64url');
      return `${id}.${encoded}.${this.mac(id, encoded).toString('base64url')}`;
    } catch (error: unknown) {
      throw error instanceof RelayTokenError ? error : new RelayTokenError('DEPENDENCY_UNAVAILABLE');
    }
  }

  verify(token: string, now: Date): RelayTokenVerification {
    try {
      if (typeof token !== 'string' || !Number.isFinite(now.getTime())) return { status: 'INVALID' };
      if (Buffer.byteLength(token, 'utf8') > MAX_ENCODED_BYTES + 256) return { status: 'INVALID' };
      const parts = token.split('.');
      if (parts.length !== 3) return { status: 'INVALID' };
      const [id, encoded, signature] = parts as [string, string, string];
      keyIdSchema.parse(id);
      if (!this.keys.has('relay', id)) return { status: 'INVALID' };
      const tag = decode(signature);
      if (tag.length !== 32 || !timingSafeEqual(tag, this.mac(id, encoded))) return { status: 'INVALID' };
      const json = decode(encoded).toString('utf8');
      const payload = payloadSchema.parse(JSON.parse(json));
      if (canonical(payload) !== json) return { status: 'INVALID' }; // strict form + no duplicate keys
      if (payload.expires_at <= payload.issued_at || payload.expires_at - payload.issued_at > RELAY_TOKEN_TTL_SECONDS) {
        return { status: 'INVALID' };
      }
      const seconds = Math.floor(now.getTime() / 1000);
      if (payload.issued_at > seconds) return { status: 'INVALID' };
      const claims: RelayClaims = { tenantId: payload.tenant_id, callId: payload.call_id, configVersion: payload.config_version, reason: payload.reason };
      if (!validRelayClaims(claims)) return { status: 'INVALID' };
      return seconds >= payload.expires_at ? { status: 'EXPIRED', claims } : { status: 'VALID', claims };
    } catch {
      return { status: 'INVALID' };
    }
  }
}
