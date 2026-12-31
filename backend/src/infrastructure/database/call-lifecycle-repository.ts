import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { AuditCodec, EncryptionPermit } from '../../modules/audit/application/ports.js';
import type { OperationOutcome } from '../../modules/audit/domain/outcome.js';
import type { CallFactResult, CallFactsRepository, TrustedCallIdentity } from '../../modules/calls/application/apply-ai-facts.js';
import type { CallLifecycleCandidate, CallLifecycleCandidates } from '../../modules/calls/application/reconcile-call-lifecycle.js';
import { CallLifecycleError, mergeAiFact } from '../../modules/calls/domain/lifecycle.js';
import type { AiFact, CallLifecycleBinding, CallState } from '../../modules/calls/domain/lifecycle.js';
import { PgAuditRepository } from './audit-repository.js';
import type { AuditLink } from './audit-repository.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';
import { poolTransaction } from './pool-transaction.js';

interface SessionRow extends Omit<CallState, 'startHour' | 'endHour'>, AuditLink, Record<string, unknown> {
  startHour: string | null; endHour: string | null; version: string; expiryText: string; lifecycleAlert: boolean; usageAlert: boolean;
}
interface UsageRow extends Record<string, unknown> { used: string; limit: number; activated: boolean; expired: boolean; expiryAlert: boolean; minutesAlert: boolean }

function nonceCollision(error: unknown): boolean {
  for (let depth = 0; depth < 3 && typeof error === 'object' && error !== null; depth += 1) {
    const value = error as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (value.code === '23505' && value.constraint === 'audit_key_nonce') return true;
    error = value.cause;
  }
  return false;
}
const sameState = (a: CallState, b: CallState) => a.aiState === b.aiState && a.presence === b.presence
  && a.usageState === b.usageState && a.chargedMinutes === b.chargedMinutes
  && a.startHour?.getTime() === b.startHour?.getTime() && a.endHour?.getTime() === b.endHour?.getTime();

/** One tenant/one commit. This adapter never creates admissions, dispatches
 * providers, estimates unknown duration, changes booking gates or upserts
 * missing/expired sessions. Crypto quota is supplied before acquiring locks.
 */
export class PgCallLifecycleRepository implements CallFactsRepository, CallLifecycleCandidates {
  private readonly audits: PgAuditRepository;
  #available = true;
  constructor(private readonly pool: Pool, codec: AuditCodec, private readonly immediateProfile?: string) {
    this.audits = new PgAuditRepository(codec);
    pool.on('error', () => { this.#available = false; });
  }

  async resolveBoundCall(callId: string, binding: CallLifecycleBinding): Promise<TrustedCallIdentity | null> {
    const { rows } = await this.pool.query<{ tenantId: string }>(`SELECT tenant_id AS "tenantId"
      FROM public.call_sessions WHERE call_id=$1 AND provider_profile_ref=$2
        AND provider_call_ref=$3 AND provider_ai_ref=$4 AND expires_at>clock_timestamp()`,
    [callId, binding.profileRef, binding.callRef, binding.aiRef]);
    return rows[0] === undefined ? null : { callId, tenantId: rows[0].tenantId };
  }

  async list(after: string | null, limit: number): Promise<readonly CallLifecycleCandidate[]> {
    // The existing provider lookup inspects call legs, not Media Streams.
    const { rows } = await this.pool.query<Omit<CallLifecycleCandidate, 'binding'> & CallLifecycleBinding>(
      `WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS now)
      SELECT s.tenant_id AS "tenantId",s.call_id AS "callId",s.provider_profile_ref AS "profileRef",
        s.provider_call_ref AS "callRef",s.provider_ai_ref AS "aiRef",s.expires_at AS "expiresAt",
        (s.ai_state IN ('ADMITTED','ACTIVE') AND s.ai_deadline_at<=i.now) AS "needsEndConfirmation"
      FROM public.call_sessions s JOIN public.tenant_config c USING (tenant_id) CROSS JOIN instant i
      WHERE s.expires_at>i.now AND (c.lifecycle='CONFIGURED' OR c.erase_after>i.now)
         AND s.provider_call_ref IS NOT NULL AND s.provider_ai_ref IS NOT NULL
         AND s.voice_runtime IS DISTINCT FROM 'media-streams'
         AND ($3::text IS NULL OR s.provider_profile_ref=$3)
        AND (s.ai_state='END_UNCONFIRMED' OR (s.ai_state='ENDED' AND s.usage_state='PENDING')
           OR (s.ai_state IN ('ADMITTED','ACTIVE') AND (s.ai_deadline_at<=i.now OR $3::text IS NOT NULL)))
        AND ($1::uuid IS NULL OR s.call_id>$1::uuid)
       ORDER BY s.call_id LIMIT $2`, [after, limit, this.immediateProfile ?? null]);
    return rows.map(({ profileRef, callRef, aiRef, ...candidate }) =>
      ({ ...candidate, binding: { profileRef, callRef, aiRef } }));
  }

  async apply(identity: TrustedCallIdentity, fact: AiFact, permit: EncryptionPermit,
    expectedBinding?: CallLifecycleBinding): Promise<CallFactResult> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (!this.#available) throw new Error();
        return await poolTransaction<CallFactResult>(this.pool, async (tx) => {
          const { tenantId, callId } = identity;
          await lockTenantRows(tx, tenantId);
          const { now, cutoff } = await databaseTime(tx);
          const configured = await tx.execute(sql`SELECT tenant_id FROM public.tenant_config WHERE tenant_id=${tenantId}
            AND (lifecycle='CONFIGURED' OR erase_after>${cutoff}::timestamptz)`);
          const loaded = await tx.execute<SessionRow>(sql`SELECT ai_state AS "aiState",ai_presence AS presence,
            usage_state AS "usageState",charged_minutes AS "chargedMinutes",ai_start_hour AS "startHour",ai_end_hour AS "endHour",
            audit_state AS "auditState",audit_id AS "auditId",version::text,expires_at::text AS "expiryText",
            lifecycle_alert_recorded AS "lifecycleAlert",usage_alert_recorded AS "usageAlert"
            FROM public.call_sessions WHERE tenant_id=${tenantId} AND call_id=${callId} AND expires_at>${cutoff}::timestamptz
              ${expectedBinding === undefined ? sql`` : sql`AND provider_profile_ref=${expectedBinding.profileRef}
                AND provider_call_ref=${expectedBinding.callRef} AND provider_ai_ref=${expectedBinding.aiRef}`}`);
          if (configured.rowCount !== 1 || loaded.rows[0] === undefined) return { status: 'CALL_UNAVAILABLE' };
          const previous = { ...loaded.rows[0], startHour: loaded.rows[0].startHour === null ? null : new Date(loaded.rows[0].startHour),
            endHour: loaded.rows[0].endHour === null ? null : new Date(loaded.rows[0].endHour) };
          if (previous.auditState === 'LINKED' && previous.presence !== 'CONNECTED') throw new CallLifecycleError('CALL_STATE_INVALID');
          const merged = mergeAiFact(previous, fact, now);
          if (merged === 'REJECTED') return { status: 'REJECTED' };
          const gate = (await tx.execute<{ state: string; callId: string | null; version: string }>(sql`SELECT state,
            call_id AS "callId",owner_version::text AS version FROM public.call_gates WHERE tenant_id=${tenantId}`)).rows[0];
          const usage = (await tx.execute<UsageRow>(sql`SELECT used_minutes::text AS used,minutes_limit AS "limit",
            activated_at IS NOT NULL AS activated,COALESCE(ends_at<=${cutoff}::timestamptz,false) AS expired,
            expiry_alert_recorded AS "expiryAlert",minutes_alert_recorded AS "minutesAlert"
            FROM public.pilot_usage WHERE tenant_id=${tenantId}`)).rows[0];
          if (gate === undefined || usage === undefined) throw new CallLifecycleError('CALL_STATE_INVALID');
          if (merged === 'FINAL_CONFLICT') {
            if (!previous.usageAlert) {
              const recorded = await tx.execute(sql`UPDATE public.call_sessions SET usage_alert_recorded=true,version=version+1
                WHERE tenant_id=${tenantId} AND call_id=${callId} AND version=${previous.version} AND expires_at>clock_timestamp()`);
              if (recorded.rowCount !== 1) throw new CallLifecycleError('CALL_STATE_INVALID');
              await this.alert(tx, tenantId, 'USAGE_UNRESOLVED', 'AI_FINAL_CONFLICT', cutoff, previous.expiryText);
            }
            const live = await tx.execute(sql`SELECT 1 FROM public.call_sessions WHERE tenant_id=${tenantId}
              AND call_id=${callId} AND expires_at>clock_timestamp()`);
            if (live.rowCount !== 1) throw new CallLifecycleError('CALL_STATE_INVALID');
            return { status: 'FINAL_CONFLICT' };
          }
          if (previous.aiState !== 'ENDED' && (gate.state !== 'BUSY' || gate.callId !== callId)) throw new CallLifecycleError('CALL_STATE_INVALID');
          const operations = await tx.execute<OperationOutcome & Record<string, unknown>>(sql`SELECT kind,status FROM public.operations
            WHERE tenant_id=${tenantId} AND call_id=${callId} AND expires_at>clock_timestamp() ORDER BY operation_id`);
          const audit = await this.audits.synchronize(tx, tenantId, previous, previous, merged, operations.rows, permit);
          const settle = previous.usageState === 'PENDING' && merged.usageState === 'SETTLED';
          const used = BigInt(usage.used) + (settle ? BigInt(merged.chargedMinutes!) : 0n);
          const expiryAlert = usage.activated && usage.expired && !usage.expiryAlert;
          const minutesAlert = usage.activated && used >= BigInt(usage.limit) && !usage.minutesAlert;
          const lifecycleAlert = merged.aiState === 'END_UNCONFIRMED' && !previous.lifecycleAlert;
          const usageAlert = merged.aiState === 'ENDED' && merged.usageState === 'PENDING' && !previous.usageAlert;
          const sessionChanged = !sameState(previous, merged) || audit.auditId !== previous.auditId
            || audit.auditState !== previous.auditState || lifecycleAlert || usageAlert;
          if (sessionChanged) {
            const updated = await tx.execute(sql`UPDATE public.call_sessions SET ai_state=${merged.aiState},ai_presence=${merged.presence},
              usage_state=${merged.usageState},charged_minutes=${merged.chargedMinutes},ai_start_hour=${merged.startHour},ai_end_hour=${merged.endHour},
              audit_state=${audit.auditState},audit_id=${audit.auditId},lifecycle_alert_recorded=${previous.lifecycleAlert || lifecycleAlert},
              usage_alert_recorded=${previous.usageAlert || usageAlert},version=version+1
              WHERE tenant_id=${tenantId} AND call_id=${callId} AND version=${previous.version} AND expires_at>clock_timestamp()`);
            if (updated.rowCount !== 1) throw new CallLifecycleError('CALL_STATE_INVALID');
          }
          if (audit.deleteExpiredId !== null) await this.audits.deleteExpired(tx, tenantId, audit.deleteExpiredId);
          if (settle || expiryAlert || minutesAlert) {
            await tx.execute(sql`UPDATE public.pilot_usage SET used_minutes=${used.toString()},
              expiry_alert_recorded=${usage.expiryAlert || expiryAlert},minutes_alert_recorded=${usage.minutesAlert || minutesAlert} WHERE tenant_id=${tenantId}`);
          }
          let released = false;
          if (merged.aiState === 'ENDED' && gate.state === 'BUSY' && gate.callId === callId) {
            const result = await tx.execute(sql`UPDATE public.call_gates SET state='IDLE',call_id=NULL,lease_until=NULL,owner_version=owner_version+1
              WHERE tenant_id=${tenantId} AND call_id=${callId} AND owner_version=${gate.version}`);
            if (result.rowCount !== 1) throw new CallLifecycleError('CALL_STATE_INVALID');
            released = true;
          }
          if (lifecycleAlert) await this.alert(tx, tenantId, 'AI_RECOVERY_REQUIRED', 'AI_END_UNCONFIRMED', cutoff, previous.expiryText);
          if (usageAlert) await this.alert(tx, tenantId, 'USAGE_UNRESOLVED', 'AI_DURATION_UNKNOWN', cutoff, previous.expiryText);
          if (expiryAlert) await this.alert(tx, tenantId, 'PILOT_EXPIRED', 'PILOT_ENDED', cutoff);
          if (minutesAlert) await this.alert(tx, tenantId, 'PILOT_MINUTES_EXHAUSTED', 'MINUTES_EXHAUSTED', cutoff);
          const stillLive = await tx.execute(sql`SELECT 1 FROM public.call_sessions WHERE tenant_id=${tenantId}
            AND call_id=${callId} AND expires_at>clock_timestamp()`);
          if (stillLive.rowCount !== 1) throw new CallLifecycleError('CALL_STATE_INVALID');
          return { status: sessionChanged || audit.changed || settle || released || expiryAlert || minutesAlert ? 'APPLIED' : 'REPLAY' };
        });
      } catch (error: unknown) {
        if (attempt < 2 && nonceCollision(error)) continue; // Whole transaction rolled back; never replay external actions.
        if (error instanceof CallLifecycleError) throw error;
        throw new CallLifecycleError('CALL_LIFECYCLE_FAILED');
      }
    }
    throw new CallLifecycleError('CALL_LIFECYCLE_FAILED');
  }

  private async alert(tx: TenantTransaction, tenantId: string, category: string, code: string,
    cutoff: string, sourceExpiry?: string): Promise<void> {
    const requiresReview = category !== 'PILOT_EXPIRED' && category !== 'PILOT_MINUTES_EXHAUSTED';
    await tx.execute(sql`INSERT INTO public.technical_alerts (alert_id,tenant_id,category,code,requires_review,first_seen_at,expires_at)
      VALUES (${randomUUID()},${tenantId},${category},${code},${requiresReview},${cutoff}::timestamptz,
        LEAST(${cutoff}::timestamptz+interval '168 hours',${sourceExpiry ?? null}::timestamptz))`);
  }
}
