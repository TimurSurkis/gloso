import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { KeyringSnapshot } from '../keyring.js';
import type { AuditCodec, EncryptionPermit } from '../../modules/audit/application/ports.js';
import type { OperationOutcome } from '../../modules/audit/domain/outcome.js';
import { CallLifecycleError } from '../../modules/calls/domain/lifecycle.js';
import type { CallState } from '../../modules/calls/domain/lifecycle.js';
import { OperationError, notificationStatusOf, operationKeyMaterial, validOutcome } from '../../modules/calls/domain/operation.js';
import type { ClaimResult, FinalizeResult, HandlingState, NotificationStatus, OperationClaim, OperationKind,
  OperationResultCode, OperationStatus, OperationOutcomeInput } from '../../modules/calls/domain/operation.js';
import type { AuthorizeRequest, FinalizeRequest, OperationRepository, ReplayLookupResult, SmsRetryRequest } from '../../modules/calls/application/manage-operation.js';
import { PgAuditRepository } from './audit-repository.js';
import type { AuditLink } from './audit-repository.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';
import { poolTransaction } from './pool-transaction.js';

interface SessionRow extends Record<string, unknown>, AuditLink {
  aiState: string; presence: string; usageState: string; chargedMinutes: number | null;
  startHour: string | null; endHour: string | null; handling: string;
  primaryOperationId: string | null; primaryOperationKind: string | null;
  keyId: string; expiryText: string; version: string;
}

interface ConfigRow extends Record<string, unknown> {
  lifecycle: string; configVersion: string; mode: string; calendarRef: string | null;
  calendarProfileRef: string | null; smsProfileRef: string | null; employeePhone: string | null;
}

interface OperationRow extends Record<string, unknown> {
  operationId: string; kind: string; status: string; resultCode: string | null;
  ownerToken: string | null; ownerVersion: string; dispatchState: string; dispatchAttempt: number;
  expiryText: string; callId: string; smsAlertRecorded: boolean;
}


function operationCollision(error: unknown): boolean {
  for (let depth = 0; depth < 3 && typeof error === 'object' && error !== null; depth += 1) {
    const value = error as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (value.code === '23505' && (value.constraint === 'operation_key_identity'
      || value.constraint === 'one_primary_claim_per_call'
      || value.constraint === 'one_notification_per_booking')) return true;
    error = value.cause;
  }
  return false;
}

function decodeState(row: SessionRow): CallState {
  return { aiState: row.aiState as CallState['aiState'], presence: row.presence as CallState['presence'],
    usageState: row.usageState as CallState['usageState'], chargedMinutes: row.chargedMinutes,
    startHour: row.startHour === null ? null : new Date(row.startHour),
    endHour: row.endHour === null ? null : new Date(row.endHour) };
}

/**
 * Durable single-operation adapter. All methods run one short tenant
 * transaction under the common lock order; no provider HTTP happens here.
 * `claim` commits the PENDING/PREPARED intent before any external call, so a
 * crashed worker leaves a reconcilable row rather than an invisible side effect.
 */
export class PgCallOperationRepository implements OperationRepository {
  private readonly audits: PgAuditRepository;
  #available = true;
  constructor(private readonly pool: Pool, private readonly keys: KeyringSnapshot, codec: AuditCodec) {
    this.audits = new PgAuditRepository(codec);
    pool.on('error', () => { this.#available = false; });
  }

  async claim(trusted: { tenantId: string; callId: string }, claim: OperationClaim): Promise<ClaimResult> {
    if (claim.kind === 'BOOKING_SMS') return this.claimBookingSms(trusted, claim);
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<ClaimResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, trusted.tenantId);
        const { cutoff } = await databaseTime(tx);
        const session = await readSession(tx, trusted, cutoff);
        if (session === null) return { status: 'CALL_CONTEXT_EXPIRED' };

        // The session pins the idempotency generation for its whole window so a
        // key rotation cannot change the logical operation identity.
        let digest: Buffer;
        try {
          digest = createHmac('sha256', this.keys.key('idempotency', session.keyId))
            .update(operationKeyMaterial(claim.kind, trusted.callId, claim), 'utf8').digest();
        } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }

        const existing = await findOperation(tx, trusted.tenantId, digest, cutoff);
        if (existing !== null) return replay(tx, trusted.tenantId, existing, cutoff);

        const config = await readConfig(tx, trusted.tenantId, cutoff);
        if (config === null) return { status: 'DEPENDENCY_UNAVAILABLE' };

        if (session.handling === 'HANDLED') return { status: 'CALL_ALREADY_HANDLED' };
        if (session.handling === 'IN_PROGRESS' || session.handling === 'UNCERTAIN')
          return { status: 'PENDING_VERIFICATION' };
        if (session.aiState !== 'ACTIVE' || session.presence !== 'CONNECTED') return { status: 'CALL_NOT_ACTIVE' };
        if (config.lifecycle !== 'CONFIGURED') return { status: 'TENANT_NOT_SERVICEABLE' };

        let providerProfileRef: string;
        let calendarRef: string | null = null;
        let externalRef: string | null = null;
        if (claim.kind === 'BOOKING') {
          if (config.mode !== 'CALENDAR' || config.calendarRef === null || config.calendarProfileRef === null)
            return { status: 'STALE_SLOT' };
          if (config.configVersion !== claim.configVersion) return { status: 'STALE_SLOT' };
          const service = (await tx.execute<{ duration: number; enabled: boolean }>(sql`SELECT
            duration_minutes AS duration,enabled FROM public.services
            WHERE tenant_id=${trusted.tenantId} AND id=${claim.serviceId}`)).rows[0];
          if (service === undefined) return { status: 'SERVICE_NOT_FOUND' };
          if (!service.enabled || service.duration !== (claim.endAt.getTime() - claim.startAt.getTime()) / 60_000)
            return { status: 'STALE_SLOT' };
          const gate = (await tx.execute<{ state: string }>(sql`SELECT state FROM public.booking_gates
            WHERE tenant_id=${trusted.tenantId}`)).rows[0];
          if (gate === undefined) return { status: 'DEPENDENCY_UNAVAILABLE' };
          if (gate.state !== 'IDLE') return { status: 'PENDING_VERIFICATION' };
          providerProfileRef = config.calendarProfileRef;
          calendarRef = config.calendarRef;
          // 32 lowercase hex chars: a subset of Google's base32hex alphabet.
          externalRef = randomBytes(16).toString('hex');
        } else {
          if (config.smsProfileRef === null) return { status: 'TENANT_NOT_SERVICEABLE' };
          providerProfileRef = config.smsProfileRef;
        }

        const operationId = randomUUID();
        const ownerToken = randomUUID();
        await tx.execute(sql`INSERT INTO public.operations
          (operation_id,tenant_id,call_id,kind,operation_key,status,provider_profile_ref,calendar_ref,external_ref,
           owner_token,dispatch_state,first_seen_at,expires_at)
          VALUES (${operationId},${trusted.tenantId},${trusted.callId},${claim.kind},${digest},'PENDING',
            ${providerProfileRef},${calendarRef},${externalRef},${ownerToken},'PREPARED',
            ${cutoff}::timestamptz,${session.expiryText}::timestamptz)`);
        const sessionUpdate = await tx.execute(sql`UPDATE public.call_sessions SET handling_state='IN_PROGRESS',
          primary_operation_id=${operationId},primary_operation_kind=${claim.kind},version=version+1
          WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId} AND handling_state='OPEN'
            AND expires_at>clock_timestamp()`);
        if (sessionUpdate.rowCount !== 1) throw new OperationError('OPERATION_FAILED');
        if (claim.kind === 'BOOKING') {
          const gateUpdate = await tx.execute(sql`UPDATE public.booking_gates SET state='BUSY',call_id=${trusted.callId},
            operation_id=${operationId},operation_kind='BOOKING',operation_expires_at=${session.expiryText}::timestamptz,
            owner_token=${ownerToken},lease_until=${cutoff}::timestamptz+interval '30 seconds',owner_version=owner_version+1
            WHERE tenant_id=${trusted.tenantId} AND state='IDLE'`);
          if (gateUpdate.rowCount !== 1) throw new OperationError('OPERATION_FAILED');
        }
        return { status: 'CLAIMED', operationId, ownerToken, ownerVersion: '0',
          expiresAt: new Date(session.expiryText), operationKind: claim.kind, providerProfileRef,
          calendarRef, externalRef, smsRecipient: claim.kind === 'RELAY_SMS' ? config.employeePhone : null };
      });
    } catch (error: unknown) {
      if (error instanceof OperationError) throw error;
      if (operationCollision(error)) return this.replayAfterCollision(trusted, claim);
      return { status: 'DEPENDENCY_UNAVAILABLE' };
    }
  }

  /**
   * Child `BOOKING_SMS` claim (R-01 §6/§7): only one notification per confirmed
   * parent BOOKING of the same tenant/call. It never changes session handling,
   * the primary reference or the booking gate. The recipient/profile are pinned
   * in the returned claim so a later config change cannot redirect the send.
   */
  private async claimBookingSms(trusted: { tenantId: string; callId: string },
    claim: { readonly kind: 'BOOKING_SMS'; readonly parentOperationId: string }): Promise<ClaimResult> {
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<ClaimResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, trusted.tenantId);
        const { cutoff } = await databaseTime(tx);
        const session = await readSession(tx, trusted, cutoff);
        if (session === null) return { status: 'CALL_CONTEXT_EXPIRED' };
        let digest: Buffer;
        try {
          digest = createHmac('sha256', this.keys.key('idempotency', session.keyId))
            .update(operationKeyMaterial('BOOKING_SMS', trusted.callId, claim), 'utf8').digest();
        } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }

        // Same stable key returns the original child, never a second send.
        const existing = await findOperation(tx, trusted.tenantId, digest, cutoff);
        if (existing !== null) return replay(tx, trusted.tenantId, existing, cutoff);

        // Parent must be a COMPLETED BOOKING of this same tenant/call and live.
        const parent = (await tx.execute<{ operationId: string }>(sql`SELECT operation_id AS "operationId"
          FROM public.operations WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId}
            AND operation_id=${claim.parentOperationId} AND kind='BOOKING' AND status='COMPLETED'
            AND result_code='BOOKED' AND expires_at>${cutoff}::timestamptz`)).rows[0];
        if (parent === undefined) return { status: 'PARENT_NOT_ELIGIBLE' };

        // One notification per booking; also enforced by the partial unique index.
        const child = await findChildByParent(tx, trusted.tenantId, trusted.callId,
          claim.parentOperationId, cutoff);
        if (child !== null) return replay(tx, trusted.tenantId, child, cutoff);

        const config = await readConfig(tx, trusted.tenantId, cutoff);
        if (config === null || config.lifecycle !== 'CONFIGURED') return { status: 'TENANT_NOT_SERVICEABLE' };
        if (config.smsProfileRef === null) return { status: 'TENANT_NOT_SERVICEABLE' };

        const operationId = randomUUID();
        const ownerToken = randomUUID();
        await tx.execute(sql`INSERT INTO public.operations
          (operation_id,tenant_id,call_id,kind,operation_key,status,parent_operation_id,parent_kind,
           provider_profile_ref,calendar_ref,external_ref,owner_token,dispatch_state,first_seen_at,expires_at)
          VALUES (${operationId},${trusted.tenantId},${trusted.callId},'BOOKING_SMS',${digest},'PENDING',
            ${claim.parentOperationId},'BOOKING',${config.smsProfileRef},NULL,NULL,${ownerToken},'PREPARED',
            ${cutoff}::timestamptz,${session.expiryText}::timestamptz)`);
        return { status: 'CLAIMED', operationId, ownerToken, ownerVersion: '0',
          expiresAt: new Date(session.expiryText), operationKind: 'BOOKING_SMS',
          providerProfileRef: config.smsProfileRef, calendarRef: null, externalRef: null,
          smsRecipient: config.employeePhone };
      });
    } catch (error: unknown) {
      if (error instanceof OperationError) throw error;
      if (operationCollision(error)) return this.replayAfterCollision(trusted, claim);
      return { status: 'DEPENDENCY_UNAVAILABLE' };
    }
  }

  /** Read-only replay lookup: same stable key, never a new PENDING intent. */
  async lookup(trusted: { tenantId: string; callId: string }, claim: OperationClaim): Promise<ReplayLookupResult | null> {
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<ReplayLookupResult | null>(this.pool, async (tx) => {
        await lockTenantRows(tx, trusted.tenantId);
        const { cutoff } = await databaseTime(tx);
        const session = await readSession(tx, trusted, cutoff);
        if (session === null) return { status: 'CALL_CONTEXT_EXPIRED' };
        let digest: Buffer;
        try {
          digest = createHmac('sha256', this.keys.key('idempotency', session.keyId))
            .update(operationKeyMaterial(claim.kind, trusted.callId, claim), 'utf8').digest();
        } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }
        const existing = await findOperation(tx, trusted.tenantId, digest, cutoff);
        return existing === null ? null : replay(tx, trusted.tenantId, existing, cutoff);
      });
    } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }
  }

  authorize(trusted: { tenantId: string; callId: string }, request: AuthorizeRequest) {
    return this.authorizeAttempt(trusted, request, 0);
  }

  authorizeSmsRetry(trusted: { tenantId: string; callId: string }, request: SmsRetryRequest) {
    return this.authorizeAttempt(trusted, request, request.dispatchAttempt);
  }

  private async authorizeAttempt(trusted: { tenantId: string; callId: string }, request: AuthorizeRequest, previousAttempt: number) {
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' as const };
    const expectedState = previousAttempt === 0 ? 'PREPARED' : 'AUTHORIZED';
    try {
      return await poolTransaction(this.pool, async (tx) => {
        await lockTenantRows(tx, trusted.tenantId);
        const { cutoff } = await databaseTime(tx);
        const operation = await readOperation(tx, trusted, request.operationId, cutoff);
        if (operation === null) return { status: 'NOT_AUTHORIZED' as const, reason: 'EXPIRED' as const };
        if (operation.ownerToken !== request.ownerToken || operation.ownerVersion !== request.ownerVersion)
          return { status: 'NOT_AUTHORIZED' as const, reason: 'OWNER_MISMATCH' as const };
        if (operation.status !== 'PENDING' || operation.dispatchState !== expectedState
          || (previousAttempt !== 0 && operation.kind === 'BOOKING'))
          return { status: 'NOT_AUTHORIZED' as const, reason: 'NOT_PREPARED' as const };
        const config = await readConfig(tx, trusted.tenantId, cutoff);
        if (config === null || config.lifecycle !== 'CONFIGURED')
          return { status: 'NOT_AUTHORIZED' as const, reason: 'TENANT_NOT_SERVICEABLE' as const };
        if (operation.kind === 'BOOKING') {
          if (config.mode !== 'CALENDAR' || request.configVersion === undefined
            || request.configVersion !== config.configVersion)
            return { status: 'NOT_AUTHORIZED' as const, reason: 'CONFIG_CHANGED' as const };
          const gate = (await tx.execute<{ state: string; callId: string | null; operationId: string | null;
            ownerToken: string | null; live: boolean }>(sql`SELECT state,call_id AS "callId",
            operation_id AS "operationId",owner_token AS "ownerToken",lease_until>${cutoff}::timestamptz AS live
            FROM public.booking_gates WHERE tenant_id=${trusted.tenantId}`)).rows[0];
          if (gate === undefined || gate.state !== 'BUSY' || gate.callId !== trusted.callId
            || gate.operationId !== operation.operationId || gate.ownerToken !== request.ownerToken || !gate.live)
            return { status: 'NOT_AUTHORIZED' as const, reason: 'GATE_NOT_HELD' as const };
        }
        const updated = await tx.execute<{ version: string; attempt: number }>(sql`UPDATE public.operations
          SET dispatch_state='AUTHORIZED',dispatch_attempt=dispatch_attempt+1,owner_version=owner_version+1
          WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId} AND operation_id=${operation.operationId}
            AND owner_token=${request.ownerToken} AND owner_version=${request.ownerVersion}
            AND status='PENDING' AND dispatch_state=${expectedState} AND dispatch_attempt=${previousAttempt}
            AND dispatch_attempt<3 AND expires_at>clock_timestamp()
          RETURNING owner_version::text AS version,dispatch_attempt AS attempt`);
        if (updated.rows[0] === undefined) return { status: 'NOT_AUTHORIZED' as const, reason: 'OWNER_MISMATCH' as const };
        return { status: 'AUTHORIZED' as const, operationId: operation.operationId,
          ownerVersion: updated.rows[0].version, dispatchAttempt: updated.rows[0].attempt };
      });
    } catch (error: unknown) {
      if (error instanceof OperationError) throw error;
      return { status: 'DEPENDENCY_UNAVAILABLE' as const };
    }
  }

  async finalize(trusted: { tenantId: string; callId: string }, request: FinalizeRequest,
    permit: EncryptionPermit): Promise<FinalizeResult> {
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<FinalizeResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, trusted.tenantId);
        const { cutoff } = await databaseTime(tx);
        return this.finalizeLocked(tx, trusted, request, permit, cutoff);
      });
    } catch (error: unknown) {
      if (error instanceof OperationError) throw error;
      if (error instanceof CallLifecycleError) throw error;
      return { status: 'DEPENDENCY_UNAVAILABLE' };
    }
  }

  /** Caller holds the tenant lock across the lifecycle change and cancellation. */
  cancelPreparedLocked(tx: TenantTransaction, trusted: { tenantId: string; callId: string },
    owner: Omit<FinalizeRequest, 'outcome'>, kind: string, permit: EncryptionPermit | undefined, cutoff: string) {
    return this.finalizeLocked(tx, trusted, {
      ...owner, outcome: { status: 'FAILED', resultCode: kind === 'BOOKING' ? 'REJECTED_NO_EFFECT' : 'NOT_SENT' },
    }, permit, cutoff, true);
  }

  private async finalizeLocked(tx: TenantTransaction, trusted: { tenantId: string; callId: string },
    request: FinalizeRequest, permit: EncryptionPermit | undefined, cutoff: string, revokeOwner = false): Promise<FinalizeResult> {
    const operation = await readOperation(tx, trusted, request.operationId, cutoff);
    if (operation === null) return { status: 'EXPIRED' };
    const kind = operation.kind as OperationKind;
    // The child settles only its own row and a safe SMS_FAILURE signal.
    const notification = kind === 'BOOKING_SMS';
    if (!validOutcome(kind, request.outcome)) return { status: 'INVALID_TRANSITION' };
    if (operation.status !== 'PENDING') {
      const same = operation.status === request.outcome.status
        && (request.outcome.status === 'UNCERTAIN' || operation.resultCode === request.outcome.resultCode);
      return same ? { status: 'REPLAY' } : { status: 'OWNER_MISMATCH' };
    }
    if (operation.ownerToken !== request.ownerToken || operation.ownerVersion !== request.ownerVersion)
      return { status: 'OWNER_MISMATCH' };
    if (revokeOwner && operation.dispatchState !== 'PREPARED') return { status: 'INVALID_TRANSITION' };
    if (request.outcome.status === 'COMPLETED' && operation.dispatchState !== 'AUTHORIZED')
      return { status: 'INVALID_TRANSITION' };

    const session = await readSession(tx, trusted, cutoff);
    if (session === null) return { status: 'EXPIRED' };
    if (!notification && (session.handling !== 'IN_PROGRESS'
      || session.primaryOperationId !== operation.operationId
      || session.primaryOperationKind !== kind)) return { status: 'INVALID_TRANSITION' };

    // Reproject only primary outcomes; the child cannot change the call audit.
    let deleteExpiredId: string | null = null;
    if (!notification) {
      if (permit === undefined) throw new OperationError('OPERATION_FAILED');
      const rows = (await tx.execute<{ operationId: string; kind: string; status: string }>(sql`SELECT
        operation_id AS "operationId",kind,status FROM public.operations
        WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId} AND expires_at>${cutoff}::timestamptz`)).rows;
      const projection: OperationOutcome[] = rows.map((row) => ({ kind: row.kind as OperationOutcome['kind'],
        status: (row.operationId === operation.operationId ? request.outcome.status : row.status) as OperationStatus }));
      const state = decodeState(session);
      const audit = await this.audits.synchronize(tx, trusted.tenantId, session, state, state, projection, permit);
      deleteExpiredId = audit.deleteExpiredId;
    }

    const resultCode = request.outcome.status === 'UNCERTAIN' ? null : request.outcome.resultCode;
    const smsFailure = kind === 'BOOKING' ? null : smsFailureCode(request.outcome);
    const emitSmsAlert = smsFailure !== null && !operation.smsAlertRecorded;
    const expiryCheck = revokeOwner ? sql`${cutoff}::timestamptz` : sql`clock_timestamp()`;
    const updated = await tx.execute(sql`UPDATE public.operations SET status=${request.outcome.status},
      result_code=${resultCode},owner_version=owner_version+1${emitSmsAlert ? sql`,sms_alert_recorded=true` : sql``}
      ${revokeOwner ? sql`,owner_token=NULL` : sql``}
      WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId} AND operation_id=${operation.operationId}
        AND owner_token=${request.ownerToken} AND owner_version=${request.ownerVersion}
        AND status='PENDING' AND expires_at>${expiryCheck}`);
    if (updated.rowCount !== 1) return { status: 'OWNER_MISMATCH' };
    if (emitSmsAlert) {
      await tx.execute(sql`INSERT INTO public.technical_alerts
        (alert_id,tenant_id,category,code,requires_review,first_seen_at,expires_at)
        VALUES (${randomUUID()},${trusted.tenantId},'SMS_FAILURE',${smsFailure},true,
          ${cutoff}::timestamptz,LEAST(${cutoff}::timestamptz+interval '168 hours',${operation.expiryText}::timestamptz))`);
    }

    if (notification) {
      return { status: 'APPLIED', operationStatus: request.outcome.status,
        handlingState: session.handling as HandlingState };
    }

    const handling = request.outcome.status === 'COMPLETED' ? 'HANDLED'
      : request.outcome.status === 'UNCERTAIN' ? 'UNCERTAIN' : 'OPEN';
    const sessionUpdate = request.outcome.status === 'FAILED'
      ? await tx.execute(sql`UPDATE public.call_sessions SET handling_state='OPEN',primary_operation_id=NULL,
          primary_operation_kind=NULL,version=version+1 WHERE tenant_id=${trusted.tenantId}
          AND call_id=${trusted.callId} AND handling_state='IN_PROGRESS'
          AND primary_operation_id=${operation.operationId} AND primary_operation_kind=${kind}`)
      : await tx.execute(sql`UPDATE public.call_sessions SET handling_state=${handling},version=version+1
          WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId} AND handling_state='IN_PROGRESS'
          AND primary_operation_id=${operation.operationId} AND primary_operation_kind=${kind}`);
    if (sessionUpdate.rowCount !== 1) throw new OperationError('OPERATION_FAILED');

    if (kind === 'BOOKING') {
      if (request.outcome.status === 'UNCERTAIN') {
        const gateUpdate = await tx.execute(sql`UPDATE public.booking_gates SET state='RECOVERY_REQUIRED',
          owner_token=NULL,lease_until=NULL,recovery_alert_recorded=true,owner_version=owner_version+1
          WHERE tenant_id=${trusted.tenantId} AND state='BUSY' AND call_id=${trusted.callId}
            AND operation_id=${operation.operationId} AND owner_token=${request.ownerToken}`);
        if (gateUpdate.rowCount !== 1) throw new OperationError('OPERATION_FAILED');
        await tx.execute(sql`INSERT INTO public.technical_alerts
          (alert_id,tenant_id,category,code,requires_review,first_seen_at,expires_at)
          VALUES (${randomUUID()},${trusted.tenantId},'CALENDAR_RECOVERY_REQUIRED','CALENDAR_OUTCOME_UNKNOWN',true,
            ${cutoff}::timestamptz,LEAST(${cutoff}::timestamptz+interval '168 hours',${operation.expiryText}::timestamptz))`);
      } else {
        const gateUpdate = await tx.execute(sql`UPDATE public.booking_gates SET state='IDLE',call_id=NULL,
          operation_id=NULL,operation_kind=NULL,operation_expires_at=NULL,owner_token=NULL,lease_until=NULL,
          recovery_alert_recorded=false,owner_version=owner_version+1
          WHERE tenant_id=${trusted.tenantId} AND state='BUSY' AND call_id=${trusted.callId}
            AND operation_id=${operation.operationId} AND owner_token=${request.ownerToken}`);
        if (gateUpdate.rowCount !== 1) throw new OperationError('OPERATION_FAILED');
      }
    }
    if (deleteExpiredId !== null) await this.audits.deleteExpired(tx, trusted.tenantId, deleteExpiredId);
    return { status: 'APPLIED', operationStatus: request.outcome.status, handlingState: handling };
  }

  private async replayAfterCollision(trusted: { tenantId: string; callId: string }, claim: OperationClaim) {
    try {
      return await poolTransaction<ClaimResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, trusted.tenantId);
        const { cutoff } = await databaseTime(tx);
        const session = await readSession(tx, trusted, cutoff);
        if (session === null) return { status: 'CALL_CONTEXT_EXPIRED' };
        const digest = createHmac('sha256', this.keys.key('idempotency', session.keyId))
          .update(operationKeyMaterial(claim.kind, trusted.callId, claim), 'utf8').digest();
        const existing = await findOperation(tx, trusted.tenantId, digest, cutoff);
        if (existing !== null) return replay(tx, trusted.tenantId, existing, cutoff);
        if (claim.kind === 'BOOKING_SMS') {
          const child = await findChildByParent(tx, trusted.tenantId, trusted.callId,
            claim.parentOperationId, cutoff);
          if (child !== null) return replay(tx, trusted.tenantId, child, cutoff);
        }
        return { status: 'DEPENDENCY_UNAVAILABLE' as const };
      });
    } catch { return { status: 'DEPENDENCY_UNAVAILABLE' as const }; }
  }
}

async function readSession(tx: TenantTransaction, trusted: { tenantId: string; callId: string },
  cutoff: string): Promise<SessionRow | null> {
  const result = await tx.execute<SessionRow>(sql`SELECT ai_state AS "aiState",ai_presence AS presence,
    usage_state AS "usageState",charged_minutes AS "chargedMinutes",ai_start_hour AS "startHour",
    ai_end_hour AS "endHour",audit_state AS "auditState",audit_id AS "auditId",handling_state AS handling,
    primary_operation_id AS "primaryOperationId",primary_operation_kind AS "primaryOperationKind",
    idempotency_key_id AS "keyId",expires_at::text AS "expiryText",version::text
    FROM public.call_sessions WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId}
      AND expires_at>${cutoff}::timestamptz`);
  return result.rows[0] ?? null;
}

async function readConfig(tx: TenantTransaction, tenantId: string, cutoff: string): Promise<ConfigRow | null> {
  const result = await tx.execute<ConfigRow>(sql`SELECT lifecycle,config_version::text AS "configVersion",mode,
    calendar_ref AS "calendarRef",calendar_profile_ref AS "calendarProfileRef",sms_profile_ref AS "smsProfileRef",
    employee_phone AS "employeePhone" FROM public.tenant_config
    WHERE tenant_id=${tenantId} AND (lifecycle='CONFIGURED' OR erase_after>${cutoff}::timestamptz)`);
  return result.rows[0] ?? null;
}

async function findOperation(tx: TenantTransaction, tenantId: string, digest: Buffer,
  cutoff: string): Promise<OperationRow | null> {
  const result = await tx.execute<OperationRow>(sql`SELECT operation_id AS "operationId",kind,status,
    result_code AS "resultCode",owner_token AS "ownerToken",owner_version::text AS "ownerVersion",
    dispatch_state AS "dispatchState",dispatch_attempt AS "dispatchAttempt",expires_at::text AS "expiryText",
    call_id AS "callId" FROM public.operations WHERE tenant_id=${tenantId} AND operation_key=${digest}
      AND expires_at>${cutoff}::timestamptz`);
  return result.rows[0] ?? null;
}

/** Existing child notification of a parent BOOKING, if any (live row only). */
async function findChildByParent(tx: TenantTransaction, tenantId: string, callId: string,
  parentOperationId: string, cutoff: string): Promise<OperationRow | null> {
  const result = await tx.execute<OperationRow>(sql`SELECT operation_id AS "operationId",kind,status,
    result_code AS "resultCode",owner_token AS "ownerToken",owner_version::text AS "ownerVersion",
    dispatch_state AS "dispatchState",dispatch_attempt AS "dispatchAttempt",expires_at::text AS "expiryText",
    call_id AS "callId",sms_alert_recorded AS "smsAlertRecorded" FROM public.operations
    WHERE tenant_id=${tenantId} AND call_id=${callId} AND parent_operation_id=${parentOperationId}
      AND kind='BOOKING_SMS' AND expires_at>${cutoff}::timestamptz`);
  return result.rows[0] ?? null;
}

function smsFailureCode(outcome: OperationOutcomeInput): 'SMS_REJECTED' | 'SMS_OUTCOME_UNKNOWN' | 'SMS_NOT_SENT' | null {
  if (outcome.status === 'UNCERTAIN') return 'SMS_OUTCOME_UNKNOWN';
  if (outcome.status !== 'FAILED') return null;
  if (outcome.resultCode === 'NOT_SENT') return 'SMS_NOT_SENT';
  return 'SMS_REJECTED';
}

async function readOperation(tx: TenantTransaction, trusted: { tenantId: string; callId: string },
  operationId: string, cutoff: string): Promise<OperationRow | null> {
  const result = await tx.execute<OperationRow>(sql`SELECT operation_id AS "operationId",kind,status,
    result_code AS "resultCode",owner_token AS "ownerToken",owner_version::text AS "ownerVersion",
    dispatch_state AS "dispatchState",dispatch_attempt AS "dispatchAttempt",expires_at::text AS "expiryText",
    call_id AS "callId",sms_alert_recorded AS "smsAlertRecorded"
    FROM public.operations WHERE tenant_id=${trusted.tenantId} AND call_id=${trusted.callId}
      AND operation_id=${operationId} AND expires_at>${cutoff}::timestamptz`);
  return result.rows[0] ?? null;
}

async function replay(tx: TenantTransaction, tenantId: string, row: OperationRow, cutoff: string): Promise<Extract<ClaimResult, { status: 'OPERATION_REPLAY' }>> {
  const kind = row.kind as OperationKind;
  let notification: NotificationStatus | null = null;
  if (kind === 'BOOKING' && row.status === 'COMPLETED') {
    const child = (await tx.execute<{ status: string; resultCode: string | null }>(sql`SELECT status,
      result_code AS "resultCode" FROM public.operations WHERE tenant_id=${tenantId}
      AND parent_operation_id=${row.operationId} AND expires_at>${cutoff}::timestamptz`)).rows[0];
    notification = child === undefined ? 'UNKNOWN'
      : notificationStatusOf(child.status as OperationStatus, child.resultCode as OperationResultCode | null);
  }
  return { status: 'OPERATION_REPLAY', operationId: row.operationId, operationKind: kind,
    operationStatus: row.status as OperationStatus, resultCode: row.resultCode as OperationResultCode | null,
    notificationStatus: notification };
}
