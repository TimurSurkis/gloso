import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { AdminCursor, CursorScope } from '../shared/application/admin-records.js';
import { cursorTokenSchema } from '../shared/application/admin-records.js';
import { tenantIdSchema } from '../modules/tenants/application/validation.js';
import { TenantAdminError } from '../modules/tenants/domain/tenant.js';
import type { KeyringSnapshot } from './keyring.js';
import { keyIdSchema } from './keyring.js';

const epoch = z.number().int().min(0).max(253_402_300_799);
const payloadSchema = z.object({ version: z.literal(1), resource: z.enum(['operations', 'audits']), tenant_id: tenantIdSchema,
  last_id: tenantIdSchema, limit: z.number().int().min(1).max(100), issued_at: epoch, expires_at: epoch }).strict();
function canonical(value: z.infer<typeof payloadSchema>): string {
  return JSON.stringify({ expires_at: value.expires_at, issued_at: value.issued_at, last_id: value.last_id,
    limit: value.limit, resource: value.resource, tenant_id: value.tenant_id, version: value.version });
}
function decode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error();
  return bytes;
}
export class HmacAdminCursor implements AdminCursor {
  constructor(private readonly keys: KeyringSnapshot) {}
  private mac(id: string, encoded: string): Buffer {
    return createHmac('sha256', this.keys.key('cursor', id)).update(`gloso:cursor:v1:${id}.${encoded}`, 'utf8').digest();
  }
  verify(token: string, scope: CursorScope, now: Date): string {
    try {
      cursorTokenSchema.parse(token);
      const parts = token.split('.'); if (parts.length !== 3) throw new Error();
      const [id, encoded, signature] = parts as [string, string, string];
      keyIdSchema.parse(id); if (!this.keys.has('cursor', id)) throw new Error();
      const tag = decode(signature); if (tag.length !== 32 || !timingSafeEqual(tag, this.mac(id, encoded))) throw new Error();
      const json = decode(encoded).toString('utf8'); const payload = payloadSchema.parse(JSON.parse(json));
      if (canonical(payload) !== json) throw new Error();
      const seconds = Math.floor(now.getTime() / 1000);
      if (!Number.isSafeInteger(seconds) || payload.issued_at > seconds || payload.expires_at <= seconds
        || payload.expires_at <= payload.issued_at || payload.expires_at - payload.issued_at > 900
        || payload.tenant_id !== scope.tenantId || payload.resource !== scope.resource || payload.limit !== scope.limit) throw new Error();
      return payload.last_id;
    } catch { throw new TenantAdminError('INVALID_CURSOR'); }
  }
  issue(scope: CursorScope, lastId: string, now: Date, rowExpiry: Date): string {
    try {
      const seconds = Math.floor(now.getTime() / 1000);
      const payload = payloadSchema.parse({ version: 1, resource: scope.resource, tenant_id: scope.tenantId, last_id: lastId,
        limit: scope.limit, issued_at: seconds, expires_at: Math.min(seconds + 900, Math.floor(rowExpiry.getTime() / 1000)) });
      if (payload.expires_at <= payload.issued_at) throw new Error();
      const id = this.keys.writerId('cursor'); const encoded = Buffer.from(canonical(payload)).toString('base64url');
      return cursorTokenSchema.parse(`${id}.${encoded}.${this.mac(id, encoded).toString('base64url')}`);
    } catch { throw new TenantAdminError('DEPENDENCY_UNAVAILABLE'); }
  }
}
