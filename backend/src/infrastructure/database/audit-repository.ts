import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { AuditCodec, EncryptionPermit } from '../../modules/audit/application/ports.js';
import type { EncryptedAudit } from '../../modules/audit/domain/audit.js';
import { auditOutcome } from '../../modules/audit/domain/outcome.js';
import type { OperationOutcome } from '../../modules/audit/domain/outcome.js';
import { CallLifecycleError } from '../../modules/calls/domain/lifecycle.js';
import type { CallState } from '../../modules/calls/domain/lifecycle.js';
import { databaseTime } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';

export interface AuditLink { auditState: 'NONE' | 'LINKED' | 'DETACHED'; auditId: string | null }
export interface AuditChange extends AuditLink { changed: boolean; deleteExpiredId: string | null }

/** Transaction-bound, not an HTTP/general-purpose audit upsert. Caller has
 * acquired the full tenant lock order, and must apply link/detach and any
 * session/usage changes in this SAME transaction before deleting expired rows.
 */
export class PgAuditRepository {
  constructor(private readonly codec: AuditCodec) {}

  async synchronize(tx: TenantTransaction, tenantId: string, link: AuditLink, previous: CallState, next: CallState,
    operations: readonly OperationOutcome[], permit: EncryptionPermit): Promise<AuditChange> {
    const unchanged = { ...link, changed: false, deleteExpiredId: null };
    if (link.auditState === 'DETACHED' || next.presence !== 'CONNECTED') return unchanged;
    const hourStart = next.endHour ?? next.startHour;
    if (hourStart === null) throw new CallLifecycleError('CALL_STATE_INVALID');
    const expiresAt = new Date(hourStart.getTime() + 720 * 3_600_000);
    const detached = (id: string | null): AuditChange => ({ auditState: 'DETACHED', auditId: null, changed: true, deleteExpiredId: id });
    let row: EncryptedAudit | undefined;
    if (link.auditState === 'LINKED') {
      if (link.auditId === null) throw new CallLifecycleError('CALL_STATE_INVALID');
      // Only encrypted projection with a LIVE expiry predicate, after metadata
      // row locks. An expired row is never fetched/decrypted for convenience.
      const live = await tx.execute<Omit<EncryptedAudit, 'revision' | 'hourStart' | 'expiresAt'>
        & { revision: string; hourStart: string; expiresAt: string }>(sql`SELECT
        audit_id AS "auditId",tenant_id AS "tenantId",hour_start AS "hourStart",expires_at AS "expiresAt",
        format_version AS "formatVersion",key_id AS "keyId",revision::text,nonce,ciphertext,auth_tag AS "authTag"
        FROM public.audit_logs WHERE tenant_id=${tenantId} AND audit_id=${link.auditId} AND expires_at>clock_timestamp()`);
      if (live.rows[0] === undefined) {
        const exists = await tx.execute(sql`SELECT 1 FROM public.audit_logs WHERE tenant_id=${tenantId} AND audit_id=${link.auditId}`);
        if (exists.rowCount !== 1) throw new CallLifecycleError('CALL_STATE_INVALID');
        return detached(link.auditId);
      }
      row = { ...live.rows[0], revision: BigInt(live.rows[0].revision),
        hourStart: new Date(live.rows[0].hourStart), expiresAt: new Date(live.rows[0].expiresAt) };
    }
    const { now } = await databaseTime(tx);
    if (row !== undefined && row.expiresAt <= now) return detached(row.auditId);
    if (expiresAt <= now) return detached(row?.auditId ?? null);
    const current = row === undefined ? undefined : this.codec.decrypt(row, now);
    if (row !== undefined && ((previous.endHour ?? previous.startHour)?.getTime() !== row.hourStart.getTime()
      || current?.chargedMinutes !== previous.chargedMinutes)) throw new CallLifecycleError('CALL_STATE_INVALID');
    const payload = { chargedMinutes: next.chargedMinutes,
      outcome: operations.length === 0 ? current?.outcome ?? null : auditOutcome(operations) };
    if (row !== undefined && row.hourStart.getTime() === hourStart.getTime()
      && current?.chargedMinutes === payload.chargedMinutes && current.outcome === payload.outcome) return unchanged;
    const encrypted = this.codec.encrypt({ auditId: row?.auditId ?? randomUUID(), tenantId, hourStart, expiresAt,
      revision: row === undefined ? 0n : row.revision + 1n }, payload, permit, now);
    if (row === undefined) {
      const inserted = await tx.execute(sql`INSERT INTO public.audit_logs
        (audit_id,tenant_id,hour_start,expires_at,format_version,key_id,revision,nonce,ciphertext,auth_tag)
        SELECT ${encrypted.auditId},${tenantId},${hourStart},${expiresAt},${encrypted.formatVersion},${encrypted.keyId},
          ${encrypted.revision.toString()},${Buffer.from(encrypted.nonce)},${Buffer.from(encrypted.ciphertext)},${Buffer.from(encrypted.authTag)}
        WHERE ${expiresAt}::timestamptz>clock_timestamp() RETURNING audit_id`);
      return inserted.rowCount === 1 ? { auditState: 'LINKED', auditId: encrypted.auditId, changed: true, deleteExpiredId: null } : detached(null);
    }
    const updated = await tx.execute(sql`UPDATE public.audit_logs SET hour_start=${hourStart},expires_at=${expiresAt},
      format_version=${encrypted.formatVersion},key_id=${encrypted.keyId},revision=${encrypted.revision.toString()},
      nonce=${Buffer.from(encrypted.nonce)},ciphertext=${Buffer.from(encrypted.ciphertext)},auth_tag=${Buffer.from(encrypted.authTag)}
      WHERE tenant_id=${tenantId} AND audit_id=${row.auditId} AND revision=${row.revision.toString()}
        AND expires_at>clock_timestamp() RETURNING audit_id`);
    if (updated.rowCount === 1) return { ...link, changed: true, deleteExpiredId: null };
    // Locks exclude other writers. Distinguish an expiry crossed during local
    // crypto from a genuine CAS/integrity problem; never revive the old row.
    if (row.expiresAt <= (await databaseTime(tx)).now) return detached(row.auditId);
    throw new CallLifecycleError('CALL_STATE_INVALID');
  }

  async deleteExpired(tx: TenantTransaction, tenantId: string, auditId: string): Promise<void> {
    const deleted = await tx.execute(sql`DELETE FROM public.audit_logs WHERE tenant_id=${tenantId}
      AND audit_id=${auditId} AND expires_at<=clock_timestamp()`);
    if (deleted.rowCount !== 1) throw new CallLifecycleError('CALL_STATE_INVALID');
  }
}
