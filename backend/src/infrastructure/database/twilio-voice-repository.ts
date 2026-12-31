import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { TrustedCallIdentity } from '../../modules/calls/application/apply-ai-facts.js';
import type { CallLifecycleBinding } from '../../modules/calls/domain/lifecycle.js';
import type { KeyringSnapshot } from '../keyring.js';
import { twilioVoiceProfile } from '../twilio-voice-api.js';
import { poolTransaction } from './pool-transaction.js';
import { lockTenantRows } from './tenant-locks.js';

type BoundCall = TrustedCallIdentity & { readonly binding: CallLifecycleBinding };
type FinishAuthorization = { readonly outcome: 'AUTHORIZED'; readonly parentSid: string }
  | { readonly outcome: 'FORBIDDEN' | 'UNAVAILABLE' | 'ALREADY_REQUESTED' };
const correlationPattern = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([0-9a-f]{64})$/;

export class PgTwilioVoiceRepository {
  constructor(private readonly pool: Pool, private readonly keys: KeyringSnapshot) {}

  async tenantForNumber(number: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ id: string }>(`SELECT tenant_id AS id FROM public.tenant_config
      WHERE voice_phone=$1 AND voice_profile_ref=$2 AND lifecycle='CONFIGURED'`, [number, twilioVoiceProfile]);
    return rows[0]?.id ?? null;
  }

  async bindProgress(parentSid: string, childSid: string, eventAt: Date): Promise<BoundCall | null> {
    const { rows } = await this.pool.query<TrustedCallIdentity>(`SELECT tenant_id AS "tenantId",call_id AS "callId"
      FROM public.call_sessions WHERE provider_profile_ref=$1 AND provider_call_ref=$2
        AND voice_runtime IS DISTINCT FROM 'media-streams' AND expires_at>clock_timestamp()`,
    [twilioVoiceProfile, parentSid]);
    const identity = rows[0];
    if (!identity) return null;
    return poolTransaction(this.pool, async (tx) => {
      await lockTenantRows(tx, identity.tenantId);
      const { rows: matched } = await tx.execute<{ child: string | null }>(sql`SELECT provider_ai_ref AS child
        FROM public.call_sessions WHERE tenant_id=${identity.tenantId} AND call_id=${identity.callId}
          AND provider_profile_ref=${twilioVoiceProfile} AND provider_call_ref=${parentSid}
          AND voice_runtime IS DISTINCT FROM 'media-streams'
          AND expires_at>clock_timestamp() AND ${eventAt.toISOString()}::timestamptz<=clock_timestamp()
          AND ${eventAt.toISOString()}::timestamptz>=first_seen_at-interval '1 second'`);
      if (!matched[0] || (matched[0].child !== null && matched[0].child !== childSid)) return null;
      if (matched[0].child === null) {
        const updated = await tx.execute(sql`UPDATE public.call_sessions SET provider_ai_ref=${childSid},version=version+1
          WHERE call_id=${identity.callId} AND expires_at>clock_timestamp()`);
        if (updated.rowCount !== 1) return null;
      }
      return { ...identity, binding: { profileRef: twilioVoiceProfile, callRef: parentSid, aiRef: childSid } };
    });
  }

  async issueCorrelation(callId: string, ownerToken: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ keyId: string; owner: string }>(`SELECT idempotency_key_id AS "keyId",
      start_owner_token AS owner FROM public.call_sessions WHERE call_id=$1 AND provider_profile_ref=$2
        AND provider_call_ref IS NOT NULL AND voice_runtime IS DISTINCT FROM 'media-streams'
        AND ai_state='ADMITTED' AND start_owner_token=$3
        AND ai_deadline_at>clock_timestamp() AND expires_at>clock_timestamp()`, [callId, twilioVoiceProfile, ownerToken]);
    const row = rows[0];
    return row && this.keys.has('idempotency', row.keyId) ? `${callId}.${this.mac(callId, row.owner, row.keyId).toString('hex')}` : null;
  }

  async verifyConnectedTool(correlation: string): Promise<string | null> {
    const match = correlationPattern.exec(correlation);
    if (!match) return null;
    const [, callId, suppliedMac] = match;
    const { rows } = await this.pool.query<{ keyId: string; owner: string }>(`SELECT idempotency_key_id AS "keyId",
      start_owner_token AS owner FROM public.call_sessions WHERE call_id=$1 AND provider_profile_ref=$2
        AND provider_call_ref IS NOT NULL AND provider_ai_ref IS NOT NULL AND ai_presence='CONNECTED'
        AND voice_runtime IS DISTINCT FROM 'media-streams'
        AND start_owner_token IS NOT NULL AND expires_at>clock_timestamp()`, [callId, twilioVoiceProfile]);
    const row = rows[0];
    return row && this.matchesCorrelation(callId!, suppliedMac!, row) ? callId! : null;
  }

  async authorizeFinish(correlation: string): Promise<FinishAuthorization> {
    const match = correlationPattern.exec(correlation);
    if (!match) return { outcome: 'FORBIDDEN' };
    const [, callId, suppliedMac] = match;
    const { rows } = await this.pool.query<{ tenantId: string }>(`SELECT tenant_id AS "tenantId" FROM public.call_sessions
      WHERE call_id=$1 AND provider_profile_ref=$2 AND expires_at>clock_timestamp()`, [callId, twilioVoiceProfile]);
    const tenantId = rows[0]?.tenantId;
    if (!tenantId) return { outcome: 'FORBIDDEN' };
    return poolTransaction(this.pool, async (tx) => {
      await lockTenantRows(tx, tenantId);
      const { rows: sessions } = await tx.execute<{ keyId: string; owner: string; parent: string; requested: boolean; active: boolean }>(
        sql`SELECT s.idempotency_key_id AS "keyId", s.start_owner_token AS owner, s.provider_call_ref AS parent,
          s.voice_finish_requested AS requested,
          (s.ai_state='ACTIVE' AND s.ai_presence='CONNECTED' AND s.provider_ai_ref IS NOT NULL
             AND s.ai_deadline_at>clock_timestamp() AND g.state='BUSY' AND g.call_id=s.call_id) AS active
          FROM public.call_sessions s JOIN public.call_gates g USING (tenant_id) WHERE s.call_id=${callId}
            AND s.tenant_id=${tenantId} AND s.provider_profile_ref=${twilioVoiceProfile} AND s.expires_at>clock_timestamp()
            AND s.start_owner_token IS NOT NULL AND s.provider_call_ref IS NOT NULL
            AND s.voice_runtime IS DISTINCT FROM 'media-streams'`);
      const row = sessions[0];
      if (!row || !this.matchesCorrelation(callId!, suppliedMac!, row)) {
        return { outcome: 'FORBIDDEN' };
      }
      if (row.requested) return { outcome: 'ALREADY_REQUESTED' };
      if (!row.active) return { outcome: 'UNAVAILABLE' };
      const updated = await tx.execute(sql`UPDATE public.call_sessions SET voice_finish_requested=true,version=version+1
        WHERE call_id=${callId} AND ai_deadline_at>clock_timestamp() AND expires_at>clock_timestamp()`);
      return updated.rowCount === 1 ? { outcome: 'AUTHORIZED', parentSid: row.parent } : { outcome: 'UNAVAILABLE' };
    });
  }

  private matchesCorrelation(callId: string, suppliedMac: string, row: { keyId: string; owner: string }): boolean {
    return this.keys.has('idempotency', row.keyId)
      && timingSafeEqual(this.mac(callId, row.owner, row.keyId), Buffer.from(suppliedMac, 'hex'));
  }

  async unbound(after: string | null) {
    // Pre-migration SIP sessions have no runtime marker and still need recovery.
    return (await this.pool.query<TrustedCallIdentity & { parentSid: string; endUnconfirmed: boolean }>(
      `SELECT call_id AS "callId",tenant_id AS "tenantId",provider_call_ref AS "parentSid",
        (ai_state='ADMITTED' AND ai_deadline_at<=clock_timestamp()) AS "endUnconfirmed"
      FROM public.call_sessions WHERE provider_profile_ref=$1 AND provider_call_ref IS NOT NULL
         AND provider_ai_ref IS NULL AND ai_state IN ('ADMITTED','END_UNCONFIRMED')
         AND voice_runtime IS DISTINCT FROM 'media-streams'
        AND expires_at>clock_timestamp() AND ($2::uuid IS NULL OR call_id>$2::uuid) ORDER BY call_id LIMIT 10`,
    [twilioVoiceProfile, after])).rows;
  }

  private mac(callId: string, owner: string, keyId: string) {
    return createHmac('sha256', this.keys.key('idempotency', keyId))
      .update(`gloso:voice-tool:v1:${twilioVoiceProfile}:${callId}:${owner}`).digest();
  }
}
