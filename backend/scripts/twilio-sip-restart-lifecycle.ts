import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AesGcmAuditCodec } from '../src/infrastructure/audit-codec.js';
import { AuditBudgetStore } from '../src/infrastructure/database/audit-budget.js';
import { PgCallLifecycleRepository } from '../src/infrastructure/database/call-lifecycle-repository.js';
import { poolTransaction } from '../src/infrastructure/database/pool-transaction.js';
import { lockTenantRows } from '../src/infrastructure/database/tenant-locks.js';
import type { KeyringSnapshot } from '../src/infrastructure/keyring.js';
import { ApplyAiFacts } from '../src/modules/calls/application/apply-ai-facts.js';
import { utcHour } from '../src/modules/calls/domain/lifecycle.js';
import type { CallLifecycleBinding } from '../src/modules/calls/domain/lifecycle.js';
import { createTwilioCallMetadata } from './twilio-call-metadata.js';
import type { AnsweredSipCall } from './twilio-voice-experiment.js';
import type { VoiceProbeConfig } from './twilio-voice-probe-app.js';

const profileRef = 'twilio-ie1';

export function createSipRestartLifecycle(config: VoiceProbeConfig, tenantId: string, pool: Pool, budgetPool: Pool,
  keys: KeyringSnapshot, report: (code: string) => void, fetchImpl: typeof fetch = fetch) {
  const lifecycle = new PgCallLifecycleRepository(pool, new AesGcmAuditCodec(keys));
  const apply = new ApplyAiFacts(lifecycle);
  const budget = new AuditBudgetStore(budgetPool);
  const reserve = () => budget.reserve(keys.writerId('audit'));
  const readMetadata = createTwilioCallMetadata(config, fetchImpl);

  return {
    async saveBinding({ callId, startOwnerToken, parentSid, childSid, answeredAt }: AnsweredSipCall) {
      const binding: CallLifecycleBinding = { profileRef, callRef: parentSid, aiRef: childSid };
      await poolTransaction(pool, async (tx) => {
        await lockTenantRows(tx, tenantId);
        await tx.execute(sql`UPDATE public.call_sessions SET provider_call_ref=${parentSid}, provider_ai_ref=${childSid},
          version=version+1 WHERE tenant_id=${tenantId} AND call_id=${callId} AND start_owner_token=${startOwnerToken}
          AND provider_profile_ref=${profileRef} AND ai_state='ADMITTED' AND expires_at>clock_timestamp()
          AND provider_call_ref IS NULL AND provider_ai_ref IS NULL
          AND EXISTS (SELECT 1 FROM public.call_gates WHERE tenant_id=${tenantId} AND call_id=${callId} AND state='BUSY')`);
      });
      const result = await apply.execute({ tenantId, callId }, { type: 'CONNECTED', startedAt: new Date(answeredAt) },
        await reserve(), binding);
      if (result.status !== 'APPLIED' && result.status !== 'REPLAY') throw new Error('SIP_RESTART_BINDING_FAILED');
      report('SIP_RESTART_BINDING_SAVED');
    },

    async reconcile() {
      const { rows } = await pool.query<{ callId: string; callRef: string; aiRef: string; startHour: Date }>(
        `SELECT call_id AS "callId", provider_call_ref AS "callRef", provider_ai_ref AS "aiRef", ai_start_hour AS "startHour"
         FROM public.call_sessions WHERE tenant_id=$1 AND provider_profile_ref=$2 AND provider_call_ref IS NOT NULL
           AND provider_ai_ref IS NOT NULL AND ai_presence='CONNECTED' AND expires_at>clock_timestamp()`, [tenantId, profileRef]);
      if (rows.length !== 1) { report('SIP_RESTART_BINDING_UNAVAILABLE'); return; }
      const { callId, callRef, aiRef, startHour } = rows[0]!;
      const metadata = await readMetadata(aiRef, callRef).catch(() => undefined);
      if (!metadata || !['completed', 'in-progress'].includes(metadata.status)) {
        report('SIP_RESTART_END_UNCONFIRMED'); return;
      }
      if (metadata.status === 'in-progress') { report('SIP_RESTART_ACTIVE'); return; }

      const { start, end, seconds } = metadata;
      const now = Date.now();
      const endedAt = Number.isFinite(end) && end <= now && end >= startHour.getTime() ? new Date(end) : null;
      const validStart = Number.isFinite(start) && start <= now && utcHour(new Date(start)).getTime() === startHour.getTime();
      const knownDuration = validStart && endedAt !== null && end >= start && seconds !== undefined
        && Math.abs((end - start) / 1_000 - seconds) <= 1;
      const fact = knownDuration
        ? { type: 'ENDED', presence: 'CONNECTED', startedAt: new Date(start), endedAt, aiSeconds: seconds }
        : { type: 'ENDED', presence: 'UNKNOWN', endedAt };
      const result = await apply.execute({ tenantId, callId }, fact, await reserve(), { profileRef, callRef, aiRef });
      report(`SIP_RESTART_FACT_${result.status}`);
      if (result.status !== 'APPLIED' && result.status !== 'REPLAY') return;
      report(knownDuration ? `SIP_RESTART_AI_SECONDS_${seconds}` : 'SIP_RESTART_DURATION_UNAVAILABLE');
      const { rows: usage } = await pool.query<{ charged: number | null; used: string; gate: string }>(
        `SELECT s.charged_minutes AS charged, p.used_minutes::text AS used, g.state AS gate
         FROM public.call_sessions s JOIN public.pilot_usage p USING (tenant_id) JOIN public.call_gates g USING (tenant_id)
         WHERE s.call_id=$1 AND s.tenant_id=$2 AND s.expires_at>clock_timestamp()`, [callId, tenantId]);
      if (usage[0]) {
        const { charged, used, gate } = usage[0];
        report(charged === null ? 'SIP_RESTART_USAGE_PENDING' : `SIP_RESTART_CHARGED_MINUTES_${charged}`);
        report(`SIP_RESTART_USED_MINUTES_${used}`);
        report(`SIP_RESTART_GATE_${gate}`);
      }
    },
  };
}
