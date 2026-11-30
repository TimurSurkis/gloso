import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { AdminCursor, AdminRecordsRepository, AdminResource, AuditProjection, CursorScope, ListInput, OperationProjection } from '../../shared/application/admin-records.js';
import { auditPageSchema, operationPageSchema } from '../../shared/application/admin-records.js';
import { TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import type { AuditCodec } from '../../modules/audit/application/ports.js';
import type { EncryptedAudit } from '../../modules/audit/domain/audit.js';
import { poolTransaction } from './pool-transaction.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';

type AuditRow = Omit<EncryptedAudit, 'revision' | 'hourStart' | 'expiresAt'> & { revision: string; hourStart: string; expiresAt: string };
/** No providers, encryption writes, rewrap, or saved cursor state. All expiry
 * checks use fresh DB time after lock waits, never transaction-start now(). */
export class PgAdminRecordsRepository implements AdminRecordsRepository {
  #available = true;
  constructor(private readonly pool: Pool, private readonly codec: AuditCodec, private readonly cursor: AdminCursor) {
    pool.on('error', () => { this.#available = false; });
  }
  operations(tenantId: string, input: ListInput) { return this.read('operations', tenantId, input).then((value) => operationPageSchema.parse(value)); }
  audits(tenantId: string, input: ListInput) { return this.read('audits', tenantId, input).then((value) => auditPageSchema.parse(value)); }

  private async read(resource: AdminResource, tenantId: string, input: ListInput): Promise<unknown> {
    try {
      if (!this.#available) throw new Error();
      return await poolTransaction(this.pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        const scope: CursorScope = { resource, tenantId, limit: input.limit };
        const { now } = await databaseTime(tx);
        const last = input.cursor === null ? null : this.cursor.verify(input.cursor, scope, now);
        const tenant = resource === 'audits'
          ? await tx.execute(sql`SELECT 1 FROM public.tenants WHERE id=${tenantId}`)
          : await tx.execute(sql`SELECT 1 FROM public.tenant_config WHERE tenant_id=${tenantId}
              AND (lifecycle='CONFIGURED' OR erase_after>clock_timestamp())`);
        if (tenant.rowCount !== 1) throw new TenantAdminError('TENANT_NOT_FOUND');
        let items: (OperationProjection | AuditProjection)[];
        if (resource === 'operations') {
          const result = await tx.execute<OperationProjection & Record<string, unknown>>(sql`SELECT operation_id,kind,status,result_code,parent_operation_id,
            to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
            FROM public.operations WHERE tenant_id=${tenantId} AND expires_at>clock_timestamp()
              AND (${last}::uuid IS NULL OR operation_id>${last}::uuid) ORDER BY operation_id LIMIT ${input.limit + 1}`);
          items = result.rows;
        } else {
          const result = await tx.execute<AuditRow & Record<string, unknown>>(sql`SELECT audit_id AS "auditId",tenant_id AS "tenantId",
            hour_start AS "hourStart",expires_at AS "expiresAt",format_version AS "formatVersion",key_id AS "keyId",revision::text,
            nonce,ciphertext,auth_tag AS "authTag" FROM public.audit_logs WHERE tenant_id=${tenantId} AND expires_at>clock_timestamp()
              AND (${last}::uuid IS NULL OR audit_id>${last}::uuid) ORDER BY audit_id LIMIT ${input.limit + 1}`);
          items = [];
          for (const value of result.rows) {
            const instant = (await databaseTime(tx)).now;
            if (new Date(value.expiresAt) <= instant) continue; // Never decrypt expired ciphertext.
            const row = { ...value, revision: BigInt(value.revision), hourStart: new Date(value.hourStart), expiresAt: new Date(value.expiresAt) };
            const payload = this.codec.decrypt(row, instant);
            items.push({ audit_id: row.auditId, hour_start: row.hourStart.toISOString().replace('.000Z', 'Z'), expires_at: row.expiresAt.toISOString().replace('.000Z', 'Z'),
              charged_minutes: payload.chargedMinutes, outcome: payload.outcome });
          }
        }
        const final = (await databaseTime(tx)).now;
        if (input.cursor !== null) this.cursor.verify(input.cursor, scope, final);
        // Page verification instant is fixed here. Expiry during decode cannot
        // leak a row or create a cursor that extends its original lifetime.
        items = items.filter((value) => new Date(value.expires_at) > final);
        if (resource === 'operations') {
          const live = await tx.execute(sql`SELECT 1 FROM public.tenant_config WHERE tenant_id=${tenantId}
            AND (lifecycle='CONFIGURED' OR erase_after>clock_timestamp())`);
          if (live.rowCount !== 1) throw new TenantAdminError('TENANT_NOT_FOUND');
        }
        const more = items.length > input.limit; items = items.slice(0, input.limit);
        const tail = items.at(-1);
        const next = more && tail !== undefined ? this.cursor.issue(scope, 'operation_id' in tail ? tail.operation_id : tail.audit_id,
          final, new Date(tail.expires_at)) : null;
        return (resource === 'operations' ? operationPageSchema : auditPageSchema).parse({ items, next_cursor: next });
      });
    } catch (error: unknown) {
      if (error instanceof TenantAdminError) throw error;
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }
}
