import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { keyringConfig } from '../helpers/keyring.js';
import { withAdmissionFixture } from '../helpers/admission-fixtures.js';
import type { AdmissionTenantOptions } from '../helpers/admission-fixtures.js';

const identityOf = (tenantId: string, incoming = `CA${randomUUID().replaceAll('-', '')}`) =>
  ({ tenantId, providerProfileRef: 'fixture', providerIncomingIdentity: incoming });

describe('PgCallAdmissionRepository admission protocol on isolated PostgreSQL', () => {
  it('creates one ADMITTED session, occupies the call gate and stores no provider/PII reference', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const incoming = `CAdistinct${randomUUID().replaceAll('-', '')}`;
      const result = await d.admit.execute(identityOf(tenantId, incoming));
      expect(result).toMatchObject({ status: 'ADMITTED', callId: expect.any(String), startOwnerToken: expect.any(String) });
      if (result.status !== 'ADMITTED') throw new Error('unreachable');

      const session = await d.session(result.callId);
      expect(session).toMatchObject({ tenant_id: tenantId, provider_profile_ref: 'fixture', idempotency_key_id: 'current',
        ai_state: 'ADMITTED', ai_presence: 'UNKNOWN', usage_state: 'PENDING', charged_minutes: null, handling_state: 'OPEN',
        start_owner_token: result.startOwnerToken, provider_call_ref: null, provider_ai_ref: null, lifecycle_alert_recorded: false,
        usage_alert_recorded: false, version: '0' });
      expect(Buffer.isBuffer(session.admission_key)).toBe(true);
      expect(session.admission_key.length).toBe(32);
      expect(new Date(session.expires_at).getTime() - new Date(session.first_seen_at).getTime()).toBe(168 * 3_600_000);
      expect(new Date(session.ai_deadline_at).getTime() - new Date(session.first_seen_at).getTime()).toBe(180_000);
      expect(result.expiresAt.getTime()).toBe(new Date(session.expires_at).getTime());
      expect(result.aiDeadlineAt.getTime()).toBe(new Date(session.ai_deadline_at).getTime());

      const gate = await d.gate(tenantId);
      expect(gate).toMatchObject({ state: 'BUSY', call_id: result.callId, lease_until: null, owner_version: '1' });
      expect(JSON.stringify(session)).not.toContain(incoming);
    });
  });

  it('replays the same admission identity without a second session, owner or gate change', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const identity = identityOf(tenantId);
      const first = await d.admit.execute(identity);
      if (first.status !== 'ADMITTED') throw new Error('unreachable');
      const gateBefore = await d.gate(tenantId);
      const replay = await d.admit.execute(identity);
      expect(replay).toEqual({ status: 'ADMISSION_REPLAY', callId: first.callId, aiState: 'ADMITTED', expiresAt: first.expiresAt });
      expect(replay).not.toHaveProperty('startOwnerToken');
      expect(await d.sessions(tenantId)).toHaveLength(1);
      expect(await d.gate(tenantId)).toEqual(gateBefore);
    });
  });

  it('persists a policy refusal and never turns the same call into an admission after the blocker clears', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant({ pilot: 'NOT_ACTIVATED' });
      const identity = identityOf(tenantId);
      const rejected = await d.admit.execute(identity);
      expect(rejected).toMatchObject({ status: 'REJECTED', reason: 'PILOT_NOT_ACTIVATED', callId: expect.any(String) });
      if (rejected.status !== 'REJECTED' || rejected.callId === null) throw new Error('unreachable');
      const row = await d.session(rejected.callId);
      expect(row).toMatchObject({ ai_state: 'REJECTED', usage_state: 'NOT_APPLICABLE', charged_minutes: null,
        ai_presence: 'UNKNOWN', handling_state: 'OPEN', start_owner_token: null, ai_deadline_at: null });
      expect(await d.gate(tenantId)).toMatchObject({ state: 'IDLE', call_id: null, owner_version: '0' });

      await d.client.query(`UPDATE pilot_usage SET activated_at=now()-interval '1 hour',ends_at=now()+interval '13 days'
        WHERE tenant_id=$1`, [tenantId]);
      const replay = await d.admit.execute(identity);
      expect(replay).toEqual({ status: 'ADMISSION_REPLAY', callId: rejected.callId, aiState: 'REJECTED',
        expiresAt: new Date(row.expires_at) });
      expect(await d.sessions(tenantId)).toHaveLength(1);

      // A different physical call is independent and can now be admitted.
      expect(await d.admit.execute(identityOf(tenantId))).toMatchObject({ status: 'ADMITTED' });
    });
  });

  it('rejects a second call with AI_BUSY and keeps the first session/gate intact', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const first = await d.admit.execute(identityOf(tenantId));
      if (first.status !== 'ADMITTED') throw new Error('unreachable');
      const second = await d.admit.execute(identityOf(tenantId));
      expect(second).toMatchObject({ status: 'REJECTED', reason: 'AI_BUSY', callId: expect.any(String) });
      if (second.status !== 'REJECTED' || second.callId === null) throw new Error('unreachable');
      expect(await d.session(second.callId)).toMatchObject({ ai_state: 'REJECTED', usage_state: 'NOT_APPLICABLE' });
      expect(await d.session(first.callId)).toMatchObject({ ai_state: 'ADMITTED' });
      expect(await d.gate(tenantId)).toMatchObject({ state: 'BUSY', call_id: first.callId });
    });
  });

  it('maps every DB blocker to a durable refusal in schema order; booking recovery never blocks AI', async () => {
    await withAdmissionFixture(async (d) => {
      const cases: Array<[string, AdmissionTenantOptions, string, (tenantId: string) => Promise<void>]> = [
        ['configuration incomplete', { mode: 'CALENDAR', complete: false }, 'CONFIGURATION_INCOMPLETE', async () => {}],
        ['admin paused', { admissionPaused: true }, 'ADMIN_PAUSED', async () => {}],
        ['pilot not activated', { pilot: 'NOT_ACTIVATED' }, 'PILOT_NOT_ACTIVATED', async () => {}],
        ['pilot expired', { pilot: 'EXPIRED' }, 'PILOT_EXPIRED', async () => {}],
        ['minutes exhausted', { usedMinutes: 40 }, 'MINUTES_EXHAUSTED', async () => {}],
        ['call recovery required', {}, 'CALL_RECOVERY_REQUIRED',
          async (id) => { await d.client.query("UPDATE call_gates SET state='RECOVERY_REQUIRED' WHERE tenant_id=$1", [id]); }],
        ['usage recovery required', { usageRecoveryRequired: true }, 'USAGE_UNRESOLVED', async () => {}],
        ['ended with unknown duration', { unsettled: true }, 'USAGE_UNRESOLVED', async () => {}],
      ];
      for (const [label, options, reason, prepare] of cases) {
        const tenantId = await d.makeTenant(options); await prepare(tenantId);
        const result = await d.admit.execute(identityOf(tenantId));
        expect(result, label).toMatchObject({ status: 'REJECTED', reason, callId: expect.any(String) });
        if (result.status !== 'REJECTED' || result.callId === null) throw new Error('unreachable');
        expect(await d.session(result.callId), label).toMatchObject({ ai_state: 'REJECTED', usage_state: 'NOT_APPLICABLE',
          charged_minutes: null, ai_deadline_at: null });
        expect(await d.gate(tenantId), label).toMatchObject({ state: reason === 'CALL_RECOVERY_REQUIRED'
          ? 'RECOVERY_REQUIRED' : 'IDLE' });
      }

      const relayTenant = await d.makeTenant({ bookingRecovery: true });
      expect(await d.admit.execute(identityOf(relayTenant))).toMatchObject({ status: 'ADMITTED' });
    });
  });

  it('refuses offboarding/unknown/erased tenants without creating a session', async () => {
    await withAdmissionFixture(async (d) => {
      const offboarding = await d.makeTenant({ lifecycle: 'OFFBOARDING' });
      expect(await d.admit.execute(identityOf(offboarding)))
        .toEqual({ status: 'REJECTED', reason: 'TENANT_OFFBOARDING', callId: null });
      expect(await d.sessions(offboarding)).toHaveLength(0);

      const unknown = randomUUID();
      expect(await d.admit.execute(identityOf(unknown)))
        .toEqual({ status: 'REJECTED', reason: 'TENANT_UNAVAILABLE', callId: null });

      const erased = await d.makeTenant({ lifecycle: 'OFFBOARDING' });
      await d.client.query(`UPDATE tenant_config SET offboarded_at=now()-interval '400 hours',
        erase_after=now()-interval '64 hours' WHERE tenant_id=$1`, [erased]);
      expect(await d.admit.execute(identityOf(erased)))
        .toEqual({ status: 'REJECTED', reason: 'TENANT_UNAVAILABLE', callId: null });
      expect(await d.sessions(erased)).toHaveLength(0);
    });
  });

  it('fails closed without a row when readiness is unavailable', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const useCase = d.withAdmit(d.repository, { checkAdmission: async () => ({ status: 'UNAVAILABLE' }) });
      expect(await useCase.execute(identityOf(tenantId))).toEqual({ status: 'DEPENDENCY_UNAVAILABLE' });
      expect(await d.sessions(tenantId)).toHaveLength(0);
      expect(await d.gate(tenantId)).toMatchObject({ state: 'IDLE', owner_version: '0' });
    });
  });

  it('reconciles an expired AI deadline as END_UNCONFIRMED without releasing the gate or charging', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const identity = identityOf(tenantId);
      const first = await d.admit.execute(identity);
      if (first.status !== 'ADMITTED') throw new Error('unreachable');
      await d.client.query("UPDATE call_sessions SET ai_deadline_at=now()-interval '1 second' WHERE call_id=$1", [first.callId]);

      const second = await d.admit.execute(identityOf(tenantId));
      expect(second).toMatchObject({ status: 'REJECTED', reason: 'AI_BUSY' });

      const session = await d.session(first.callId);
      expect(session).toMatchObject({ ai_state: 'END_UNCONFIRMED', ai_presence: 'UNKNOWN', usage_state: 'PENDING',
        charged_minutes: null, lifecycle_alert_recorded: true });
      expect(await d.gate(tenantId)).toMatchObject({ state: 'BUSY', call_id: first.callId });

      const alerts = await d.alerts(tenantId);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ category: 'AI_RECOVERY_REQUIRED', code: 'AI_END_UNCONFIRMED',
        requires_review: true, state: 'READY', owner_token: null });
      expect(new Date(alerts[0]!.expires_at).getTime()).toBe(new Date(session.expires_at).getTime());

      expect(await d.admit.execute(identity)).toEqual({ status: 'ADMISSION_REPLAY', callId: first.callId,
        aiState: 'END_UNCONFIRMED', expiresAt: new Date(session.expires_at) });
      expect(await d.admit.execute(identityOf(tenantId))).toMatchObject({ status: 'REJECTED', reason: 'AI_BUSY' });
      expect(await d.alerts(tenantId)).toHaveLength(1);
    });
  });

  it('does not replace an expired admission identity that cleanup has not removed yet', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const identity = identityOf(tenantId);
      const first = await d.admit.execute(identity);
      if (first.status !== 'ADMITTED') throw new Error('unreachable');
      await d.client.query("UPDATE call_sessions SET expires_at=first_seen_at+interval '1 second' WHERE call_id=$1", [first.callId]);
      const replay = await d.admit.execute(identity);
      expect(replay).toEqual({ status: 'ADMISSION_REPLAY', callId: first.callId, aiState: 'ADMITTED',
        expiresAt: new Date((await d.session(first.callId)).expires_at) });
      expect(await d.sessions(tenantId)).toHaveLength(1);
    });
  });

  it('looks up admission keys across retained generations and writes new sessions with the current writer', async () => {
    await withAdmissionFixture(async (d) => {
      const oldSecret = randomBytes(32).toString('hex');
      const oldConfig = keyringConfig();
      oldConfig.idempotency = { write_key_id: 'old', keys: [{ id: 'old', secret_hex: oldSecret }] };
      const oldKeys = KeyringSnapshot.parse(JSON.stringify(oldConfig));
      const newConfig = keyringConfig();
      newConfig.idempotency = { write_key_id: 'current', keys: [{ id: 'old', secret_hex: oldSecret },
        { id: 'current', secret_hex: randomBytes(32).toString('hex') }] };
      const newKeys = KeyringSnapshot.parse(JSON.stringify(newConfig));

      const firstTenant = await d.makeTenant();
      const identity = identityOf(firstTenant);
      const first = await d.withAdmit(d.withKeys(oldKeys)).execute(identity);
      if (first.status !== 'ADMITTED') throw new Error('unreachable');
      expect((await d.session(first.callId)).idempotency_key_id).toBe('old');

      const rotated = d.withAdmit(d.withKeys(newKeys));
      expect(await rotated.execute(identity)).toEqual({ status: 'ADMISSION_REPLAY', callId: first.callId,
        aiState: 'ADMITTED', expiresAt: first.expiresAt });

      const secondTenant = await d.makeTenant();
      const second = await rotated.execute(identityOf(secondTenant));
      if (second.status !== 'ADMITTED') throw new Error('unreachable');
      expect((await d.session(second.callId)).idempotency_key_id).toBe('current');
    });
  });

  it('serializes concurrent admissions: one winner, one durable AI_BUSY loser', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const [a, b] = await Promise.all([d.repository.admit(identityOf(tenantId)), d.repository.admit(identityOf(tenantId))]);
      const statuses = [a, b].map((result) => result.status).sort();
      expect(statuses).toEqual(['ADMITTED', 'REJECTED']);
      const winner = (a.status === 'ADMITTED' ? a : b) as Extract<typeof a, { status: 'ADMITTED' }>;
      const loser = (a.status === 'REJECTED' ? a : b) as Extract<typeof a, { status: 'REJECTED' }>;
      expect(loser.reason).toBe('AI_BUSY');
      const rows = await d.sessions(tenantId);
      expect(rows.filter((row) => ['ADMITTED', 'ACTIVE', 'END_UNCONFIRMED'].includes(row.ai_state))).toHaveLength(1);
      expect(await d.gate(tenantId)).toMatchObject({ state: 'BUSY', call_id: winner.callId });
    });
  });

  it('serializes concurrent replays of the same identity: one owner, one replay', async () => {
    await withAdmissionFixture(async (d) => {
      const tenantId = await d.makeTenant();
      const identity = identityOf(tenantId);
      const [a, b] = await Promise.all([d.repository.admit(identity), d.repository.admit(identity)]);
      expect([a.status, b.status].sort()).toEqual(['ADMISSION_REPLAY', 'ADMITTED']);
      const admitted = (a.status === 'ADMITTED' ? a : b) as Extract<typeof a, { status: 'ADMITTED' }>;
      const replay = (a.status === 'ADMISSION_REPLAY' ? a : b) as Extract<typeof a, { status: 'ADMISSION_REPLAY' }>;
      expect(replay.callId).toBe(admitted.callId);
      expect(await d.sessions(tenantId)).toHaveLength(1);
    });
  });
});
