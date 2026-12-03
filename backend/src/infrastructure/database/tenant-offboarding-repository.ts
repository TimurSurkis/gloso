import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { EncryptionPermit } from '../../modules/audit/application/ports.js';
import type { BeginOffboardingInput, OffboardingRepository, OffboardingResult } from '../../modules/tenants/application/begin-offboarding.js';
import type { PgCallOperationRepository } from './call-operation-repository.js';
import { poolTransaction } from './pool-transaction.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';

export class PgTenantOffboardingRepository implements OffboardingRepository {
  constructor(private readonly pool: Pool, private readonly operations: PgCallOperationRepository,
    private readonly reserve: (count: number) => Promise<EncryptionPermit>) {}

  async begin({ tenantId, expectedConfigVersion }: BeginOffboardingInput): Promise<OffboardingResult> {
    const permits: EncryptionPermit[] = [];
    // Reserve outside tenant locks. Recheck if another call claimed an
    // operation while the encryption budget was being reserved.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await poolTransaction<OffboardingResult | number>(this.pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        const { cutoff } = await databaseTime(tx);
        const deadlineColumns = sql`
          to_char(offboarded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS offboarded_at,
          to_char(erase_after AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS erase_after`;
        const row = (await tx.execute<{ lifecycle: string; version: string; offboarded_at: string; erase_after: string }>(sql`
          SELECT lifecycle,config_version::text AS version,${deadlineColumns}
          FROM public.tenant_config WHERE tenant_id=${tenantId}`)).rows[0];
        if (row === undefined) {
          const anchor = await tx.execute(sql`SELECT 1 FROM public.tenants WHERE id=${tenantId}`);
          return { tenant_id: tenantId, code: anchor.rowCount === 1 ? 'ALREADY_ERASED' : 'TENANT_NOT_FOUND' };
        }
        if (row.lifecycle === 'OFFBOARDING') return { tenant_id: tenantId, code: 'OFFBOARDING',
          offboarded_at: row.offboarded_at, erase_after: row.erase_after };
        if (row.version !== expectedConfigVersion) return { tenant_id: tenantId, code: 'CONFIG_VERSION_CONFLICT' };

        const prepared = (await tx.execute<{ operationId: string; callId: string; kind: string; ownerToken: string; ownerVersion: string }>(sql`
          SELECT operation_id AS "operationId",call_id AS "callId",kind,owner_token AS "ownerToken",
            owner_version::text AS "ownerVersion"
          FROM public.operations WHERE tenant_id=${tenantId} AND status='PENDING'
            AND dispatch_state='PREPARED' AND dispatch_attempt=0 AND expires_at>${cutoff}::timestamptz
          ORDER BY operation_id`)).rows;
        const primaryCount = prepared.filter(({ kind }) => kind !== 'BOOKING_SMS').length;
        if (primaryCount > permits.length) return primaryCount;

        const changed = (await tx.execute<{ offboarded_at: string; erase_after: string }>(sql`
          UPDATE public.tenant_config SET lifecycle='OFFBOARDING',config_version=config_version+1,
            offboarded_at=${cutoff}::timestamptz,erase_after=${cutoff}::timestamptz+interval '336 hours',
            updated_at=${cutoff}::timestamptz
          WHERE tenant_id=${tenantId} AND lifecycle='CONFIGURED' AND config_version=${expectedConfigVersion}::bigint
          RETURNING ${deadlineColumns}`)).rows[0];
        if (changed === undefined) throw new Error('OFFBOARDING_FAILED');

        let permitIndex = 0;
        for (const { callId, kind, ...owner } of prepared) {
          const permit = kind === 'BOOKING_SMS' ? undefined : permits[permitIndex++];
          const cancelled = await this.operations.cancelPreparedLocked(tx, { tenantId, callId }, owner, kind, permit, cutoff);
          if (cancelled.status !== 'APPLIED') throw new Error('OFFBOARDING_FAILED');
        }
        await tx.execute(sql`INSERT INTO public.admin_actions
          (action_id,tenant_id,actor,action,occurred_at,expires_at)
          VALUES (${randomUUID()},${tenantId},'OPERATOR','OFFBOARDING_STARTED',
            ${cutoff}::timestamptz,${cutoff}::timestamptz+interval '168 hours')`);
        return { tenant_id: tenantId, code: 'OFFBOARDING', ...changed };
      });
      if (typeof result !== 'number') return result;
      while (permits.length < result) {
        const count = Math.min(256, result - permits.length);
        const ticket = await this.reserve(count);
        for (let index = 0; index < count; index += 1) permits.push(ticket);
      }
    }
    throw new Error('OFFBOARDING_FAILED');
  }
}
