import { createHmac, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { KeyringSnapshot } from '../keyring.js';
import type { CallAdmissionRepository } from '../../modules/calls/application/admit-call.js';
import { AdmissionError, assertFreshAdmission } from '../../modules/calls/domain/admission.js';
import type { AdmissionAiState, AdmissionResult, TrustedAdmission } from '../../modules/calls/domain/admission.js';
import { computeAdmissionBlockers, configurationCompleteFor } from '../../modules/access/application/tenant-status.js';
import { TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import { readTenantStatusSnapshot } from './tenant-status-repository.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import type { TenantTransaction } from './tenant-locks.js';
import { poolTransaction } from './pool-transaction.js';
import { recordPilotAlerts } from './pilot-alerts.js';

const ADMISSION_DOMAIN = 'gloso:admission:v1';
const ADMISSION_AI_STATES: readonly AdmissionAiState[] = ['ADMITTED', 'ACTIVE', 'END_UNCONFIRMED', 'ENDED', 'REJECTED'];
const RETENTION_MS = 168 * 3_600_000;

interface AdmissionDigest { readonly keyId: string; readonly digest: Buffer }
interface ExistingRow { readonly callId: string; readonly tenantId: string; readonly aiState: AdmissionAiState; readonly expiresAt: Date }
interface RawExisting extends Record<string, unknown> {
  callId: string; tenantId: string; aiState: string; expiresAt: string; admissionKey: Buffer; keyId: string;
}

function admissionDigests(keys: KeyringSnapshot, trusted: TrustedAdmission): AdmissionDigest[] {
  const canonical = JSON.stringify([ADMISSION_DOMAIN, trusted.providerProfileRef, trusted.providerIncomingIdentity]);
  return keys.ids('idempotency').map((keyId) => ({ keyId,
    digest: createHmac('sha256', keys.key('idempotency', keyId)).update(canonical, 'utf8').digest() }));
}

function admissionCollision(error: unknown): boolean {
  for (let depth = 0; depth < 3 && typeof error === 'object' && error !== null; depth += 1) {
    const value = error as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (value.code === '23505' && value.constraint === 'call_admission_identity') return true;
    error = value.cause;
  }
  return false;
}

function decodeExisting(row: RawExisting, digests: readonly AdmissionDigest[], tenantId: string): ExistingRow {
  const matched = digests.find((value) => value.digest.equals(row.admissionKey));
  if (matched === undefined || matched.keyId !== row.keyId || row.tenantId !== tenantId
    || !ADMISSION_AI_STATES.includes(row.aiState as AdmissionAiState)) throw new AdmissionError('ADMISSION_FAILED');
  return { callId: row.callId, tenantId: row.tenantId, aiState: row.aiState as AdmissionAiState, expiresAt: new Date(row.expiresAt) };
}

/** Admission HMAC is looked up across every retained idempotency generation;
 * a new row always uses the current writer. The key is derived from the
 * provider profile and the adapter's technical call identity, never a phone
 * number or personal content. */
export class PgCallAdmissionRepository implements CallAdmissionRepository {
  #available = true;
  constructor(private readonly pool: Pool, private readonly keys: KeyringSnapshot) {
    pool.on('error', () => { this.#available = false; });
  }

  async admit(trusted: TrustedAdmission): Promise<AdmissionResult> {
    const { source } = trusted;
    if (source !== undefined && (source.binding.profileRef !== trusted.providerProfileRef
      || source.binding.callRef !== trusted.providerIncomingIdentity)) throw new AdmissionError('ADMISSION_INVALID');
    if (!this.#available) return { status: 'DEPENDENCY_UNAVAILABLE' };
    const digests = admissionDigests(this.keys, trusted);
    const writer = digests.find((value) => value.keyId === this.keys.writerId('idempotency'));
    if (writer === undefined) return { status: 'DEPENDENCY_UNAVAILABLE' };
    try {
      return await poolTransaction<AdmissionResult>(this.pool, async (tx) => {
        await lockTenantRows(tx, trusted.tenantId);
        const { now, cutoff } = await databaseTime(tx);
        if (source !== undefined) assertFreshAdmission(source.occurredAt, now);
        const live = await tx.execute<{ lifecycle: string; voiceProfile: string | null; voiceNumber: string | null }>(
          sql`SELECT lifecycle,voice_profile_ref AS "voiceProfile", voice_phone AS "voiceNumber" FROM public.tenant_config
          WHERE tenant_id=${trusted.tenantId} AND (lifecycle='CONFIGURED' OR erase_after>${cutoff}::timestamptz)`);
        if (live.rowCount !== 1) return { status: 'REJECTED', reason: 'TENANT_UNAVAILABLE', callId: null };
        if (source !== undefined && (live.rows[0]!.voiceProfile !== source.binding.profileRef
          || (source.expectedVoiceNumber !== undefined && live.rows[0]!.voiceNumber !== source.expectedVoiceNumber)))
          return { status: 'REJECTED', reason: 'TENANT_UNAVAILABLE', callId: null };
        if (live.rows[0]!.lifecycle === 'OFFBOARDING') return { status: 'REJECTED', reason: 'TENANT_OFFBOARDING', callId: null };

        // Without metadata binding there is nothing to inspect. Bound calls
        // are checked by the recovery worker; neither path releases the gate.
        await reconcileExpiredDeadlines(tx, trusted.tenantId, cutoff);
        await recordPilotAlerts(tx, trusted.tenantId, cutoff, 'ADMISSION');

        let snapshot;
        try { snapshot = await readTenantStatusSnapshot(tx, trusted.tenantId); }
        catch (error: unknown) {
          if (error instanceof TenantAdminError && error.code === 'TENANT_NOT_FOUND')
            return { status: 'REJECTED', reason: 'TENANT_UNAVAILABLE', callId: null };
          throw error;
        }

        const existing = await findExisting(tx, trusted, digests, cutoff);
        if (existing !== null) return { status: 'ADMISSION_REPLAY', callId: existing.callId,
          aiState: existing.aiState, expiresAt: existing.expiresAt };

        const complete = configurationCompleteFor(snapshot);
        const blockers = computeAdmissionBlockers(snapshot, complete, snapshot.now);
        const firstSeen = now;
        const expiresAt = new Date(firstSeen.getTime() + RETENTION_MS);
        if (blockers.length > 0) {
          const callId = randomUUID();
          await insertRejected(tx, trusted, writer, callId, firstSeen, expiresAt);
          return { status: 'REJECTED', reason: blockers[0]!, callId };
        }

        const callId = randomUUID();
        const startOwnerToken = randomUUID();
        const aiDeadlineAt = new Date(firstSeen.getTime() + snapshot.maxAiSeconds * 1_000);
        await insertAdmitted(tx, trusted, writer, callId, startOwnerToken, firstSeen, expiresAt, aiDeadlineAt);
        const gate = await tx.execute(sql`UPDATE public.call_gates SET state='BUSY',call_id=${callId},lease_until=NULL,
          owner_version=owner_version+1 WHERE tenant_id=${trusted.tenantId} AND state='IDLE'`);
        if (gate.rowCount !== 1) throw new AdmissionError('ADMISSION_FAILED');
        return { status: 'ADMITTED', callId, startOwnerToken, expiresAt, aiDeadlineAt, maxAiSeconds: snapshot.maxAiSeconds };
      });
    } catch (error: unknown) {
      if (error instanceof AdmissionError) throw error;
      if (admissionCollision(error)) {
        const existing = await this.readExisting(trusted, digests);
        if (existing !== null) return { status: 'ADMISSION_REPLAY', callId: existing.callId,
          aiState: existing.aiState, expiresAt: existing.expiresAt };
      }
      return { status: 'DEPENDENCY_UNAVAILABLE' };
    }
  }

  /** Fallback for an expired/unique-key race. The unique index is global on
   * `(provider_profile_ref, admission_key)`, so an old row that cleanup has
   * not removed yet cannot be replaced by a fresh seven-day window. */
  private async readExisting(trusted: TrustedAdmission, digests: readonly AdmissionDigest[]): Promise<ExistingRow | null> {
    const result = await this.pool.query<RawExisting>(`SELECT call_id AS "callId",tenant_id AS "tenantId",
      ai_state AS "aiState",expires_at::text AS "expiresAt",admission_key AS "admissionKey",idempotency_key_id AS "keyId"
      FROM public.call_sessions WHERE provider_profile_ref=$1 AND admission_key=ANY($2::bytea[])
      ORDER BY expires_at DESC LIMIT 1`, [trusted.providerProfileRef, digests.map((value) => value.digest)]);
    const row = result.rows[0];
    return row === undefined ? null : decodeExisting(row, digests, trusted.tenantId);
  }
}

async function findExisting(tx: TenantTransaction, trusted: TrustedAdmission, digests: readonly AdmissionDigest[],
  cutoff: string): Promise<ExistingRow | null> {
  const result = await tx.execute<RawExisting>(sql`SELECT call_id AS "callId",tenant_id AS "tenantId",
    ai_state AS "aiState",expires_at::text AS "expiresAt",admission_key AS "admissionKey",idempotency_key_id AS "keyId"
    FROM public.call_sessions WHERE provider_profile_ref=${trusted.providerProfileRef}
      AND admission_key IN (${sql.join(digests.map((value) => sql`${value.digest}`), sql`, `)})
      AND expires_at>${cutoff}::timestamptz ORDER BY expires_at DESC LIMIT 1`);
  const row = result.rows[0];
  return row === undefined ? null : decodeExisting(row, digests, trusted.tenantId);
}

async function reconcileExpiredDeadlines(tx: TenantTransaction, tenantId: string, cutoff: string): Promise<void> {
  const expired = await tx.execute<{ callId: string; expiresAt: string; alert: boolean }>(sql`SELECT
    call_id AS "callId",expires_at::text AS "expiresAt",lifecycle_alert_recorded AS alert
    FROM public.call_sessions WHERE tenant_id=${tenantId} AND ai_state IN ('ADMITTED','ACTIVE')
      AND (provider_call_ref IS NULL OR provider_ai_ref IS NULL)
      AND ai_deadline_at IS NOT NULL AND ai_deadline_at<=${cutoff}::timestamptz AND expires_at>${cutoff}::timestamptz`);
  for (const row of expired.rows) {
    await tx.execute(sql`UPDATE public.call_sessions SET ai_state='END_UNCONFIRMED',lifecycle_alert_recorded=true,
      version=version+1 WHERE tenant_id=${tenantId} AND call_id=${row.callId}`);
    if (!row.alert) {
      await tx.execute(sql`INSERT INTO public.technical_alerts
        (alert_id,tenant_id,category,code,requires_review,first_seen_at,expires_at)
        VALUES (${randomUUID()},${tenantId},'AI_RECOVERY_REQUIRED','AI_END_UNCONFIRMED',true,
          ${cutoff}::timestamptz,LEAST(${cutoff}::timestamptz+interval '168 hours',${row.expiresAt}::timestamptz))`);
    }
  }
}

async function insertRejected(tx: TenantTransaction, trusted: TrustedAdmission, writer: AdmissionDigest,
  callId: string, firstSeen: Date, expiresAt: Date): Promise<void> {
  await tx.execute(sql`INSERT INTO public.call_sessions
    (call_id,tenant_id,provider_profile_ref,admission_key,idempotency_key_id,ai_state,ai_presence,usage_state,
     charged_minutes,handling_state,first_seen_at,expires_at,ai_deadline_at,start_owner_token,version)
    VALUES (${callId},${trusted.tenantId},${trusted.providerProfileRef},${writer.digest},${writer.keyId},
      'REJECTED','UNKNOWN','NOT_APPLICABLE',NULL,'OPEN',${firstSeen},${expiresAt},NULL,NULL,0)`);
}

async function insertAdmitted(tx: TenantTransaction, trusted: TrustedAdmission, writer: AdmissionDigest,
  callId: string, startOwnerToken: string, firstSeen: Date, expiresAt: Date, aiDeadlineAt: Date): Promise<void> {
  const { binding, voiceRuntime } = trusted.source ?? {};
  await tx.execute(sql`INSERT INTO public.call_sessions
    (call_id,tenant_id,provider_profile_ref,admission_key,idempotency_key_id,provider_call_ref,provider_ai_ref,voice_runtime,ai_state,ai_presence,usage_state,
     charged_minutes,handling_state,first_seen_at,expires_at,ai_deadline_at,start_owner_token,version)
    VALUES (${callId},${trusted.tenantId},${trusted.providerProfileRef},${writer.digest},${writer.keyId},
      ${binding?.callRef ?? null},${binding?.aiRef ?? null},${voiceRuntime ?? null},
      'ADMITTED','UNKNOWN','PENDING',NULL,'OPEN',${firstSeen},${expiresAt},${aiDeadlineAt},${startOwnerToken},0)`);
}
