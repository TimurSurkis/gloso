import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { AuditCodec, EncryptionPermit } from '../../modules/audit/application/ports.js';
import type { OperationOutcome } from '../../modules/audit/domain/outcome.js';
import type { OperationStatus } from '../../modules/calls/domain/operation.js';
import { CallLifecycleError } from '../../modules/calls/domain/lifecycle.js';
import type { CallState } from '../../modules/calls/domain/lifecycle.js';
import { eligibleOutcome, sufficientEvidence } from '../../modules/bookings/domain/recovery.js';
import type { RecoveryCheckView, RecoveryEvidenceSource, RecoveryGateView, RecoveryObservation } from '../../modules/bookings/domain/recovery.js';
import type { RecoveryBeginResult, RecoveryCheckInput, RecoveryFinishResult, RecoveryInspection,
  RecoveryRepository, RecoveryResolveInput, RecoveryResolveRepositoryResult, RecoveryUnfinished } from '../../modules/bookings/application/recover-booking.js';
import { PgAuditRepository } from './audit-repository.js';
import type { AuditLink } from './audit-repository.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';
import { poolTransaction } from './pool-transaction.js';

/** DB row shapes stay private; nothing here is serialized to a client as-is. */
interface GateRow extends Record<string, unknown> {
  state: string; ownerVersion: string; callId: string | null; operationId: string | null;
  operationKind: string | null; operationExpiresAt: string | null; operationLive: boolean;
  ownerToken: string | null; live: boolean; alertRecorded: boolean;
}

interface OperationRow extends Record<string, unknown> {
  operationId: string; callId: string; kind: string; status: string; ownerToken: string | null;
  ownerVersion: string; dispatchState: 'PREPARED' | 'AUTHORIZED'; dispatchAttempt: number;
  providerProfileRef: string; calendarRef: string | null; externalRef: string | null;
  expiryText: string; live: boolean;
}

interface SessionRow extends Record<string, unknown>, AuditLink {
  aiState: string; presence: string; usageState: string; chargedMinutes: number | null;
  startHour: string | null; endHour: string | null; handling: string;
  primaryOperationId: string | null; primaryOperationKind: string | null; version: string;
}

interface CheckRow extends Record<string, unknown> {
  checkId: string; observation: string; evidenceSource: string; gateVersion: string;
  operationOwnerVersion: string; callId: string; operationId: string;
  operationExpiresAt: string; live: boolean; validUntil: string;
}

const iso = (expression: ReturnType<typeof sql>) => sql`to_char(${expression} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * Durable R-03 adapter. Every method is one short tenant transaction under the
 * common lock order; provider HTTP never happens here. `beginCheck` can revoke a
 * lost PREPARED/AUTHORIZED owner but never grants dispatch. `finishCheck` stores
 * only a still-valid observation for the same gate version/operation. `resolve`
 * re-validates the one-shot evidence and applies the outcome atomically with the
 * gate release and mandatory audit projection.
 */
export class PgBookingRecoveryRepository implements RecoveryRepository {
  private readonly audits: PgAuditRepository;
  #available = true;
  constructor(private readonly pool: Pool, codec: AuditCodec) {
    this.audits = new PgAuditRepository(codec);
    pool.on('error', () => { this.#available = false; });
  }

  async beginCheck(tenantId: string, input: RecoveryCheckInput): Promise<RecoveryBeginResult> {
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<RecoveryBeginResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        const { cutoff } = await databaseTime(tx);
        if (!await tenantLive(tx, tenantId, cutoff)) return { status: 'TENANT_NOT_FOUND' };
        const gate = await readGate(tx, tenantId, cutoff);
        if (gate === null) return { status: 'DEPENDENCY_UNAVAILABLE' };
        const view = gateView(gate);

        if (gate.state === 'IDLE') {
          if (gate.ownerVersion !== input.ownerVersion || input.operationId !== null)
            return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: view };
          return { status: 'NOT_REQUIRED', gate: view };
        }

        if (gate.state === 'BUSY') {
          if (gate.ownerVersion !== input.ownerVersion || gate.operationId !== input.operationId)
            return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: view };
          if (gate.live) return { status: 'REFUSED', code: 'OPERATION_IN_PROGRESS', gate: view };
          if (gate.callId === null || gate.operationId === null)
            return { status: 'DEPENDENCY_UNAVAILABLE' };
          const operation = await readOperation(tx, tenantId, gate.callId, gate.operationId, cutoff);
          if (operation === null || !operation.live) {
            const minimal = await expireReferences(tx, tenantId, cutoff);
            return { status: 'REFUSED', code: 'RECOVERY_REFERENCES_EXPIRED', gate: minimal };
          }
          if (operation.status !== 'PENDING' || operation.dispatchState === 'PREPARED' && operation.dispatchAttempt !== 0)
            return { status: 'DEPENDENCY_UNAVAILABLE' };
          const wasAuthorized = operation.dispatchState === 'AUTHORIZED' && operation.dispatchAttempt >= 1;

          const revoked = await revokeLostOwner(tx, tenantId, gate, operation, cutoff);
          operation.ownerVersion = revoked.ownerVersion;
          const revisedGate = await readGate(tx, tenantId, cutoff);
          if (revisedGate === null) throw new Error('RECOVERY_GATE_MISSING');
          const revisedView = gateView(revisedGate);
          if (!wasAuthorized) {
            const check = await writeCheck(tx, tenantId, revisedGate, operation, 'NEVER_AUTHORIZED', 'DISPATCH_REVOKED', cutoff);
            return { status: 'CHECKED', gate: revisedView, check };
          }
          return { status: 'READY', gate: revisedView, inspection: inspection(revisedGate, operation) };
        }

        // Attached or minimal RECOVERY_REQUIRED.
        if (gate.ownerVersion !== input.ownerVersion)
          return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: view };
        if (gate.callId === null || gate.operationId === null) {
          // References are already gone; no Calendar lookup can restore them.
          return { status: 'REFUSED', code: 'RECOVERY_REFERENCES_EXPIRED', gate: view };
        }
        if (gate.operationId !== input.operationId)
          return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: view };
        if (!gate.operationLive) {
          const minimal = await expireReferences(tx, tenantId, cutoff);
          return { status: 'REFUSED', code: 'RECOVERY_REFERENCES_EXPIRED', gate: minimal };
        }
        const operation = await readOperation(tx, tenantId, gate.callId, gate.operationId, cutoff);
        if (operation === null) return { status: 'DEPENDENCY_UNAVAILABLE' };
        if (operation.status !== 'UNCERTAIN') return { status: 'DEPENDENCY_UNAVAILABLE' };

        // A revoked PREPARED/0 owner is itself sufficient negative evidence; a
        // later manual check may re-issue it after the prior 5-minute check
        // expired, without a Calendar read and without granting dispatch.
        if (operation.dispatchState === 'PREPARED' && operation.dispatchAttempt === 0) {
          if (operation.ownerToken !== null) return { status: 'DEPENDENCY_UNAVAILABLE' };
          const kept = await keepSufficientCheck(tx, tenantId, cutoff, gate, operation);
          if (kept !== null) return { status: 'CHECKED', gate: view, check: kept };
          const check = await writeCheck(tx, tenantId, gate, operation, 'NEVER_AUTHORIZED', 'DISPATCH_REVOKED', cutoff);
          return { status: 'CHECKED', gate: view, check };
        }
        return { status: 'READY', gate: view, inspection: inspection(gate, operation) };
      });
    } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }
  }

  async finishCheck(tenantId: string, pending: RecoveryInspection,
    observation: RecoveryObservation): Promise<RecoveryFinishResult> {
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<RecoveryFinishResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        const { cutoff } = await databaseTime(tx);
        if (!await tenantLive(tx, tenantId, cutoff)) return { status: 'TENANT_NOT_FOUND' };
        const gate = await readGate(tx, tenantId, cutoff);
        if (gate === null) return { status: 'DEPENDENCY_UNAVAILABLE' };
        if (gate.state !== 'RECOVERY_REQUIRED' || gate.callId === null || gate.operationId !== pending.operationId
          || gate.ownerVersion !== pending.gateVersion) {
          if (gate.state === 'RECOVERY_REQUIRED' && !gate.operationLive) {
            const minimal = await expireReferences(tx, tenantId, cutoff);
            return { status: 'REFUSED', code: 'RECOVERY_REFERENCES_EXPIRED', gate: minimal };
          }
          return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: gateView(gate) };
        }
        if (!gate.operationLive) {
          const minimal = await expireReferences(tx, tenantId, cutoff);
          return { status: 'REFUSED', code: 'RECOVERY_REFERENCES_EXPIRED', gate: minimal };
        }
        const operation = await readOperation(tx, tenantId, gate.callId, gate.operationId, cutoff);
        if (operation === null || operation.status !== 'UNCERTAIN'
          || operation.ownerVersion !== pending.operationOwnerVersion)
          return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: gateView(gate) };

        const existing = await keepSufficientCheck(tx, tenantId, cutoff, gate, operation);
        if (existing !== null) return { status: 'CHECKED', gate: gateView(gate), check: existing };

        const written = await writeCheck(tx, tenantId, gate, operation, observation, 'EVENT_READ', cutoff);
        return { status: 'CHECKED', gate: gateView(gate), check: written };
      });
    } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }
  }

  async currentGate(tenantId: string): Promise<RecoveryGateView | null> {
    if (!this.#available) return null;
    try {
      return await poolTransaction(this.pool, async (tx) => {
        const { cutoff } = await databaseTime(tx);
        const gate = await readGate(tx, tenantId, cutoff);
        return gate === null ? null : gateView(gate);
      });
    } catch { return null; }
  }

  async listUnfinished(): Promise<readonly RecoveryUnfinished[]> {
    if (!this.#available) return [];
    try {
      const { rows } = await this.pool.query<RecoveryUnfinished>(`SELECT g.tenant_id AS "tenantId",
        g.call_id AS "callId",g.operation_id AS "operationId",g.state AS "gateState",
        g.owner_version::text AS "ownerVersion",
        to_char(g.lease_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "leaseUntil",
        to_char(g.operation_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "operationExpiresAt"
        FROM public.booking_gates g
        JOIN public.operations o ON o.tenant_id=g.tenant_id AND o.call_id=g.call_id AND o.operation_id=g.operation_id
        WHERE g.operation_kind='BOOKING' AND o.kind='BOOKING'
          AND g.operation_expires_at > clock_timestamp() AND o.expires_at > clock_timestamp()
          AND o.status IN ('PENDING','UNCERTAIN')
          AND g.state IN ('BUSY','RECOVERY_REQUIRED')
        ORDER BY g.tenant_id,g.operation_id`);
      return rows;
    } catch { return []; }
  }

  async resolve(tenantId: string, input: RecoveryResolveInput,
    permit: EncryptionPermit): Promise<RecoveryResolveRepositoryResult> {
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<RecoveryResolveRepositoryResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        const { cutoff } = await databaseTime(tx);
        if (!await tenantLive(tx, tenantId, cutoff)) return { status: 'TENANT_NOT_FOUND' };
        const gate = await readGate(tx, tenantId, cutoff);
        if (gate === null) return { status: 'DEPENDENCY_UNAVAILABLE' };
        if (gate.state !== 'RECOVERY_REQUIRED' || gate.callId === null || gate.operationId === null)
          return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: gateView(gate) };
        if (gate.ownerVersion !== input.ownerVersion || gate.operationId !== input.operationId)
          return { status: 'REFUSED', code: 'RECOVERY_VERSION_CONFLICT', gate: gateView(gate) };
        if (!gate.operationLive) {
          const minimal = await expireReferences(tx, tenantId, cutoff);
          return { status: 'REFUSED', code: 'RECOVERY_REFERENCES_EXPIRED', gate: minimal };
        }

        const operation = await readOperation(tx, tenantId, gate.callId, gate.operationId, cutoff);
        if (operation === null) return { status: 'DEPENDENCY_UNAVAILABLE' };
        const session = await readSession(tx, tenantId, gate.callId, cutoff);
        if (session === null) return { status: 'DEPENDENCY_UNAVAILABLE' };
        if (operation.status !== 'UNCERTAIN' || session.handling !== 'UNCERTAIN'
          || session.primaryOperationId !== operation.operationId || session.primaryOperationKind !== 'BOOKING')
          return { status: 'REFUSED', code: 'RECOVERY_EVIDENCE_REQUIRED', gate: gateView(gate) };

        const check = await readCheck(tx, tenantId, cutoff);
        if (check === null || check.checkId !== input.checkId || !check.live
          || check.gateVersion !== gate.ownerVersion || check.operationId !== operation.operationId
          || check.operationOwnerVersion !== operation.ownerVersion)
          return { status: 'REFUSED', code: 'RECOVERY_CHECK_EXPIRED', gate: gateView(gate) };

        const observation = check.observation as RecoveryObservation;
        const source = check.evidenceSource as RecoveryEvidenceSource;
        if (!sufficientEvidence(observation, source, { dispatchState: operation.dispatchState,
          dispatchAttempt: operation.dispatchAttempt, ownerRevoked: operation.ownerToken === null }))
          return { status: 'REFUSED', code: 'RECOVERY_EVIDENCE_REQUIRED', gate: gateView(gate) };
        const expected = eligibleOutcome(observation);
        if (expected === null || expected !== input.outcome)
          return { status: 'REFUSED', code: 'RECOVERY_EVIDENCE_REQUIRED', gate: gateView(gate) };

        const positive = input.outcome === 'CONFIRMED_CREATED';
        const projection = await operationProjection(tx, tenantId, gate.callId, cutoff, operation.operationId,
          positive ? 'COMPLETED' : 'FAILED');
        const state = decodeState(session);
        const audit = await this.audits.synchronize(tx, tenantId, session, state, state, projection, permit);
        if (positive && audit.auditState !== 'LINKED') throw new Error('RECOVERY_AUDIT_UNAVAILABLE');

        const updated = await tx.execute(sql`UPDATE public.operations SET status=${positive ? 'COMPLETED' : 'FAILED'},
          result_code=${positive ? 'BOOKED' : 'REJECTED_NO_EFFECT'},owner_token=NULL,owner_version=owner_version+1
          WHERE tenant_id=${tenantId} AND call_id=${gate.callId} AND operation_id=${operation.operationId}
            AND kind='BOOKING' AND status='UNCERTAIN' AND owner_version=${operation.ownerVersion}
            AND expires_at>${cutoff}::timestamptz`);
        if (updated.rowCount !== 1) throw new Error('RECOVERY_OPERATION_CAS');

        const sessionUpdate = positive
          ? await tx.execute(sql`UPDATE public.call_sessions SET handling_state='HANDLED',version=version+1
              WHERE tenant_id=${tenantId} AND call_id=${gate.callId} AND handling_state='UNCERTAIN'
                AND primary_operation_id=${operation.operationId} AND primary_operation_kind='BOOKING'`)
          : await tx.execute(sql`UPDATE public.call_sessions SET handling_state='OPEN',primary_operation_id=NULL,
              primary_operation_kind=NULL,version=version+1
              WHERE tenant_id=${tenantId} AND call_id=${gate.callId} AND handling_state='UNCERTAIN'
                AND primary_operation_id=${operation.operationId} AND primary_operation_kind='BOOKING'`);
        if (sessionUpdate.rowCount !== 1) throw new Error('RECOVERY_SESSION_CAS');

        const released = await tx.execute<{ version: string }>(sql`UPDATE public.booking_gates SET state='IDLE',
          call_id=NULL,operation_id=NULL,operation_kind=NULL,operation_expires_at=NULL,owner_token=NULL,lease_until=NULL,
          recovery_alert_recorded=false,owner_version=owner_version+1
          WHERE tenant_id=${tenantId} AND state='RECOVERY_REQUIRED' AND call_id=${gate.callId}
            AND operation_id=${operation.operationId} AND owner_version=${gate.ownerVersion}
          RETURNING owner_version::text AS version`);
        if (released.rows[0] === undefined) throw new Error('RECOVERY_GATE_CAS');

        await tx.execute(sql`DELETE FROM public.booking_recovery_checks WHERE tenant_id=${tenantId}
          AND check_id=${input.checkId}`);
        await tx.execute(sql`INSERT INTO public.admin_actions
          (action_id,tenant_id,actor,action,occurred_at,expires_at)
          VALUES (${randomUUID()},${tenantId},'ADMIN','RECOVERY_RESOLVED',${cutoff}::timestamptz,
            ${cutoff}::timestamptz + interval '168 hours')`);
        if (audit.deleteExpiredId !== null) await this.audits.deleteExpired(tx, tenantId, audit.deleteExpiredId);
        return { status: 'RESOLVED', operationId: operation.operationId, outcome: input.outcome,
          gate: { state: 'IDLE', ownerVersion: released.rows[0].version, operationId: null } };
      });
    } catch (error: unknown) {
      if (error instanceof CallLifecycleError) return { status: 'DEPENDENCY_UNAVAILABLE' };
      return { status: 'DEPENDENCY_UNAVAILABLE' };
    }
  }
}

function gateView(gate: GateRow): RecoveryGateView {
  return { state: gate.state as RecoveryGateView['state'], ownerVersion: gate.ownerVersion,
    operationId: gate.operationId };
}

function inspection(gate: GateRow, operation: OperationRow): RecoveryInspection {
  if (gate.callId === null || gate.operationId === null || operation.calendarRef === null
    || operation.externalRef === null) throw new Error('RECOVERY_OPERATION_INCOMPLETE');
  return { gateVersion: gate.ownerVersion, operationId: operation.operationId, callId: gate.callId,
    calendarRef: operation.calendarRef, providerProfileRef: operation.providerProfileRef,
    externalRef: operation.externalRef, operationOwnerVersion: operation.ownerVersion };
}

function checkView(row: CheckRow): RecoveryCheckView {
  const observation = row.observation as RecoveryObservation;
  return { checkId: row.checkId, observation, eligibleOutcome: eligibleOutcome(observation), validUntil: row.validUntil };
}

function decodeState(row: SessionRow): CallState {
  return { aiState: row.aiState as CallState['aiState'], presence: row.presence as CallState['presence'],
    usageState: row.usageState as CallState['usageState'], chargedMinutes: row.chargedMinutes,
    startHour: row.startHour === null ? null : new Date(row.startHour),
    endHour: row.endHour === null ? null : new Date(row.endHour) };
}

async function tenantLive(tx: TenantTransaction, tenantId: string, cutoff: string): Promise<boolean> {
  const row = await tx.execute(sql`SELECT 1 FROM public.tenant_config WHERE tenant_id=${tenantId}
    AND (lifecycle='CONFIGURED' OR erase_after>${cutoff}::timestamptz)`);
  return row.rowCount === 1;
}

async function readGate(tx: TenantTransaction, tenantId: string, cutoff: string): Promise<GateRow | null> {
  const row = await tx.execute<GateRow>(sql`SELECT state,owner_version::text AS "ownerVersion",
    call_id AS "callId",operation_id AS "operationId",operation_kind AS "operationKind",
    operation_expires_at::text AS "operationExpiresAt",
    (operation_expires_at > ${cutoff}::timestamptz) AS "operationLive",
    owner_token AS "ownerToken",(lease_until > ${cutoff}::timestamptz) AS live,
    recovery_alert_recorded AS "alertRecorded"
    FROM public.booking_gates WHERE tenant_id=${tenantId}`);
  return row.rows[0] ?? null;
}

async function readOperation(tx: TenantTransaction, tenantId: string, callId: string,
  operationId: string, cutoff: string): Promise<OperationRow | null> {
  const row = await tx.execute<OperationRow>(sql`SELECT operation_id AS "operationId",call_id AS "callId",kind,status,
    owner_token AS "ownerToken",owner_version::text AS "ownerVersion",dispatch_state AS "dispatchState",
    dispatch_attempt AS "dispatchAttempt",provider_profile_ref AS "providerProfileRef",
    calendar_ref AS "calendarRef",external_ref AS "externalRef",expires_at::text AS "expiryText",
    (expires_at > ${cutoff}::timestamptz) AS live
    FROM public.operations WHERE tenant_id=${tenantId} AND call_id=${callId} AND operation_id=${operationId}`);
  return row.rows[0] ?? null;
}

async function readSession(tx: TenantTransaction, tenantId: string, callId: string,
  cutoff: string): Promise<SessionRow | null> {
  const row = await tx.execute<SessionRow>(sql`SELECT ai_state AS "aiState",ai_presence AS presence,
    usage_state AS "usageState",charged_minutes AS "chargedMinutes",ai_start_hour AS "startHour",
    ai_end_hour AS "endHour",audit_state AS "auditState",audit_id AS "auditId",handling_state AS handling,
    primary_operation_id AS "primaryOperationId",primary_operation_kind AS "primaryOperationKind",
    version::text FROM public.call_sessions WHERE tenant_id=${tenantId} AND call_id=${callId}
      AND expires_at>${cutoff}::timestamptz`);
  return row.rows[0] ?? null;
}

async function readCheck(tx: TenantTransaction, tenantId: string, cutoff: string): Promise<CheckRow | null> {
  const row = await tx.execute<CheckRow>(sql`SELECT check_id AS "checkId",observation,
    evidence_source AS "evidenceSource",gate_version::text AS "gateVersion",
    operation_owner_version::text AS "operationOwnerVersion",call_id AS "callId",
    operation_id AS "operationId",operation_expires_at::text AS "operationExpiresAt",
    (valid_until > ${cutoff}::timestamptz) AS live,${iso(sql`valid_until`)} AS "validUntil"
    FROM public.booking_recovery_checks WHERE tenant_id=${tenantId}`);
  return row.rows[0] ?? null;
}

/** A still-valid, same-identity observation is never downgraded by a later read.
 * The dispatch shape is re-checked now, not only at resolve time. */
async function keepSufficientCheck(tx: TenantTransaction, tenantId: string, cutoff: string,
  gate: GateRow, operation: OperationRow): Promise<RecoveryCheckView | null> {
  const existing = await readCheck(tx, tenantId, cutoff);
  if (existing === null || !existing.live || existing.operationId !== operation.operationId
    || existing.gateVersion !== gate.ownerVersion
    || existing.operationOwnerVersion !== operation.ownerVersion) return null;
  const observation = existing.observation as RecoveryObservation;
  return sufficientEvidence(observation, existing.evidenceSource as RecoveryEvidenceSource,
    { dispatchState: operation.dispatchState, dispatchAttempt: operation.dispatchAttempt,
      ownerRevoked: operation.ownerToken === null }) ? checkView(existing) : null;
}

/** BUSY lost its worker. Both PREPARED and AUTHORIZED are turned into a durable
 * UNCERTAIN and the old owner token/version can never pass a later CAS. */
async function revokeLostOwner(tx: TenantTransaction, tenantId: string, gate: GateRow,
  operation: OperationRow, cutoff: string): Promise<{ ownerVersion: string }> {
  const operationUpdate = await tx.execute<{ ownerVersion: string }>(sql`UPDATE public.operations SET status='UNCERTAIN',
    result_code=NULL,owner_token=NULL,owner_version=owner_version+1
    WHERE tenant_id=${tenantId} AND call_id=${operation.callId} AND operation_id=${operation.operationId}
      AND kind='BOOKING' AND status='PENDING' AND owner_version=${operation.ownerVersion}
    RETURNING owner_version::text AS "ownerVersion"`);
  if (operationUpdate.rows[0] === undefined) throw new Error('RECOVERY_OPERATION_CAS');
  const sessionUpdate = await tx.execute(sql`UPDATE public.call_sessions SET handling_state='UNCERTAIN',version=version+1
    WHERE tenant_id=${tenantId} AND call_id=${operation.callId} AND handling_state='IN_PROGRESS'
      AND primary_operation_id=${operation.operationId} AND primary_operation_kind='BOOKING'`);
  if (sessionUpdate.rowCount !== 1) throw new Error('RECOVERY_SESSION_CAS');
  const gateUpdate = await tx.execute(sql`UPDATE public.booking_gates SET state='RECOVERY_REQUIRED',
    owner_token=NULL,lease_until=NULL,recovery_alert_recorded=true,owner_version=owner_version+1
    WHERE tenant_id=${tenantId} AND state='BUSY' AND call_id=${operation.callId}
      AND operation_id=${operation.operationId} AND owner_token=${gate.ownerToken}`);
  if (gateUpdate.rowCount !== 1) throw new Error('RECOVERY_GATE_CAS');
  if (!gate.alertRecorded) await insertOutcomeUnknownAlert(tx, tenantId, operation, cutoff);
  return { ownerVersion: operationUpdate.rows[0].ownerVersion };
}

async function insertOutcomeUnknownAlert(tx: TenantTransaction, tenantId: string, operation: OperationRow,
  cutoff: string): Promise<void> {
  await tx.execute(sql`INSERT INTO public.technical_alerts
    (alert_id,tenant_id,category,code,requires_review,first_seen_at,expires_at)
    VALUES (${randomUUID()},${tenantId},'CALENDAR_RECOVERY_REQUIRED','CALENDAR_OUTCOME_UNKNOWN',true,
      ${cutoff}::timestamptz,LEAST(${cutoff}::timestamptz+interval '168 hours',${operation.expiryText}::timestamptz))`);
}

async function writeCheck(tx: TenantTransaction, tenantId: string, gate: GateRow, operation: OperationRow,
  observation: RecoveryObservation, source: RecoveryEvidenceSource, cutoff: string): Promise<RecoveryCheckView> {
  if (gate.operationExpiresAt === null) throw new Error('RECOVERY_GATE_INCOMPLETE');
  const row = await tx.execute<CheckRow>(sql`INSERT INTO public.booking_recovery_checks
    (tenant_id,check_id,gate_version,operation_owner_version,call_id,operation_id,operation_kind,
     operation_expires_at,observation,evidence_source,checked_at,valid_until)
    VALUES (${tenantId},${randomUUID()},${gate.ownerVersion}::bigint,${operation.ownerVersion}::bigint,
      ${operation.callId},${operation.operationId},'BOOKING',${gate.operationExpiresAt}::timestamptz,
      ${observation},${source},${cutoff}::timestamptz,
      LEAST(${cutoff}::timestamptz + interval '5 minutes',${gate.operationExpiresAt}::timestamptz))
    ON CONFLICT (tenant_id) DO UPDATE SET check_id=EXCLUDED.check_id,gate_version=EXCLUDED.gate_version,
      operation_owner_version=EXCLUDED.operation_owner_version,call_id=EXCLUDED.call_id,
      operation_id=EXCLUDED.operation_id,operation_kind=EXCLUDED.operation_kind,
      operation_expires_at=EXCLUDED.operation_expires_at,observation=EXCLUDED.observation,
      evidence_source=EXCLUDED.evidence_source,checked_at=EXCLUDED.checked_at,valid_until=EXCLUDED.valid_until
    RETURNING check_id AS "checkId",observation,evidence_source AS "evidenceSource",
      gate_version::text AS "gateVersion",operation_owner_version::text AS "operationOwnerVersion",
      call_id AS "callId",operation_id AS "operationId",operation_expires_at::text AS "operationExpiresAt",
      (valid_until > ${cutoff}::timestamptz) AS live,${iso(sql`valid_until`)} AS "validUntil"`);
  if (row.rows[0] === undefined) throw new Error('RECOVERY_CHECK_MISSING');
  return checkView(row.rows[0]);
}

/** First remove the short-lived check, then keep only the minimal recovery gate.
 * Expired child operations/sessions are cleaned in R-01 order; a live unrelated
 * operation of the same tenant is never touched. */
async function expireReferences(tx: TenantTransaction, tenantId: string, cutoff: string): Promise<RecoveryGateView> {
  await tx.execute(sql`DELETE FROM public.booking_recovery_checks WHERE tenant_id=${tenantId}`);
  const updated = await tx.execute<{ version: string }>(sql`UPDATE public.booking_gates SET state='RECOVERY_REQUIRED',
    call_id=NULL,operation_id=NULL,operation_kind=NULL,operation_expires_at=NULL,owner_token=NULL,lease_until=NULL,
    owner_version=owner_version+1 WHERE tenant_id=${tenantId} RETURNING owner_version::text AS version`);
  if (updated.rows[0] === undefined) throw new Error('RECOVERY_GATE_MISSING');
  await tx.execute(sql`UPDATE public.call_sessions SET handling_state='OPEN',primary_operation_id=NULL,
    primary_operation_kind=NULL WHERE tenant_id=${tenantId} AND expires_at<=${cutoff}::timestamptz
    AND primary_operation_id IS NOT NULL`);
  await tx.execute(sql`DELETE FROM public.operations WHERE tenant_id=${tenantId}
    AND expires_at<=${cutoff}::timestamptz AND kind='BOOKING_SMS'`);
  await tx.execute(sql`DELETE FROM public.operations WHERE tenant_id=${tenantId}
    AND expires_at<=${cutoff}::timestamptz`);
  await tx.execute(sql`DELETE FROM public.call_sessions WHERE tenant_id=${tenantId}
    AND expires_at<=${cutoff}::timestamptz`);
  return { state: 'RECOVERY_REQUIRED', ownerVersion: updated.rows[0].version, operationId: null };
}

async function operationProjection(tx: TenantTransaction, tenantId: string, callId: string, cutoff: string,
  operationId: string, status: OperationStatus): Promise<OperationOutcome[]> {
  const rows = (await tx.execute<{ operationId: string; kind: string; status: string }>(sql`SELECT
    operation_id AS "operationId",kind,status FROM public.operations
    WHERE tenant_id=${tenantId} AND call_id=${callId} AND expires_at>${cutoff}::timestamptz`)).rows;
  return rows.map((row) => ({ kind: row.kind as OperationOutcome['kind'],
    status: (row.operationId === operationId ? status : row.status) as OperationOutcome['status'] }));
}
