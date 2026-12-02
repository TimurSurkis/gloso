import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { keyIdSchema } from './keyring.js';
import type { KeyringSnapshot } from './keyring.js';
import { SLOT_TOKEN_TTL_SECONDS, SlotTokenError, validSlotClaims } from '../modules/scheduling/domain/slot-token.js';
import type { SlotClaims, SlotTokenCodec, SlotTokenVerification } from '../modules/scheduling/domain/slot-token.js';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epoch = z.number().int().min(0).max(253_402_300_799);
const version = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);
const payloadSchema = z.object({ version: z.literal(1), tenant_id: uuid, call_id: uuid, service_id: uuid,
  start_at: epoch, end_at: epoch, config_version: version, issued_at: epoch, expires_at: epoch }).strict();
type Payload = z.infer<typeof payloadSchema>;

function canonical(value: Payload): string {
  return JSON.stringify({ call_id: value.call_id, config_version: value.config_version, end_at: value.end_at,
    expires_at: value.expires_at, issued_at: value.issued_at, service_id: value.service_id,
    start_at: value.start_at, tenant_id: value.tenant_id, version: value.version });
}

function decode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error();
  return bytes;
}

/** Infrastructure-only codec; domain/HTTP never receive key material. */
export class HmacSlotToken implements SlotTokenCodec {
  constructor(private readonly keys: KeyringSnapshot) {}

  private mac(id: string, encoded: string): Buffer {
    return createHmac('sha256', this.keys.key('slot', id)).update(`gloso:slot:v1:${id}.${encoded}`, 'utf8').digest();
  }

  issue(claims: SlotClaims, now: Date, maxExpiresAt?: Date): string {
    try {
      if (!validSlotClaims(claims) || !Number.isFinite(now.getTime())) throw new SlotTokenError('INVALID_SLOT_CLAIMS');
      const seconds = Math.floor(now.getTime() / 1000);
      let expiresAt = seconds + SLOT_TOKEN_TTL_SECONDS;
      if (maxExpiresAt !== undefined) {
        if (!Number.isFinite(maxExpiresAt.getTime())) throw new SlotTokenError('INVALID_SLOT_CLAIMS');
        expiresAt = Math.min(expiresAt, Math.floor(maxExpiresAt.getTime() / 1000)); // not beyond call expiry
      }
      const payload = payloadSchema.parse({ version: 1, tenant_id: claims.tenantId, call_id: claims.callId,
        service_id: claims.serviceId, start_at: claims.startAt.getTime() / 1000, end_at: claims.endAt.getTime() / 1000,
        config_version: claims.configVersion, issued_at: seconds, expires_at: expiresAt });
      if (payload.expires_at <= payload.issued_at) throw new SlotTokenError('DEPENDENCY_UNAVAILABLE');
      const id = this.keys.writerId('slot');
      const encoded = Buffer.from(canonical(payload)).toString('base64url');
      return `${id}.${encoded}.${this.mac(id, encoded).toString('base64url')}`;
    } catch (error: unknown) {
      throw error instanceof SlotTokenError ? error : new SlotTokenError('DEPENDENCY_UNAVAILABLE');
    }
  }

  verify(token: string, now: Date): SlotTokenVerification {
    try {
      if (typeof token !== 'string' || !Number.isFinite(now.getTime())) return { status: 'INVALID' };
      const parts = token.split('.');
      if (parts.length !== 3) return { status: 'INVALID' };
      const [id, encoded, signature] = parts as [string, string, string];
      keyIdSchema.parse(id);
      if (!this.keys.has('slot', id)) return { status: 'INVALID' };
      const tag = decode(signature);
      if (tag.length !== 32 || !timingSafeEqual(tag, this.mac(id, encoded))) return { status: 'INVALID' };
      const json = decode(encoded).toString('utf8');
      const payload = payloadSchema.parse(JSON.parse(json));
      if (canonical(payload) !== json) return { status: 'INVALID' };
      if (payload.expires_at <= payload.issued_at || payload.expires_at - payload.issued_at > SLOT_TOKEN_TTL_SECONDS) {
        return { status: 'INVALID' };
      }
      const seconds = Math.floor(now.getTime() / 1000);
      if (payload.issued_at > seconds) return { status: 'INVALID' };
      const claims: SlotClaims = { tenantId: payload.tenant_id, callId: payload.call_id, serviceId: payload.service_id,
        startAt: new Date(payload.start_at * 1000), endAt: new Date(payload.end_at * 1000), configVersion: payload.config_version };
      if (!validSlotClaims(claims)) return { status: 'INVALID' };
      return seconds >= payload.expires_at ? { status: 'EXPIRED', claims } : { status: 'VALID', claims };
    } catch {
      return { status: 'INVALID' };
    }
  }
}
