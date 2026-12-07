import { expect, it, vi } from 'vitest';
import { createSipRestartLifecycle } from '../../scripts/twilio-sip-restart-lifecycle.js';
import { registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { withAdmissionFixture } from '../helpers/admission-fixtures.js';

const config = {
  publicUrl: 'https://probe.example/twilio/voice/probe',
  accountSid: `AC${'1'.repeat(32)}`,
  authToken: '0'.repeat(32),
  calledNumber: '+15005550001',
};
const parentSid = `CA${'2'.repeat(32)}`;
const childSid = `CA${'3'.repeat(32)}`;

it.each([[60, 1], [61, 2]])('settles %s Twilio seconds once from a fresh worker (%s minutes)', async (seconds, minutes) => {
  await withAdmissionFixture(async ({ makeTenant, admit, fixture, client, keys, session, gate }) => {
    const tenantId = await makeTenant();
    await registerAuditKey(client, keys.writerId('audit'));
    const admitted = await admit.execute({ tenantId, providerProfileRef: 'twilio-ie1', providerIncomingIdentity: parentSid });
    expect(admitted.status).toBe('ADMITTED');
    if (admitted.status !== 'ADMITTED') throw new Error('test admission failed');
    const { callId, startOwnerToken } = admitted;
    const end = Math.floor(Date.now() / 1_000) * 1_000 - 1_000;
    const answeredAt = end - seconds * 1_000;
    const binding = { callId, startOwnerToken, parentSid, childSid, answeredAt };
    const report = vi.fn<(code: string) => void>();
    let remoteFields: Record<string, unknown> = { status: 'in-progress' };
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls/${childSid}.json`);
      expect(init?.method).toBeUndefined();
      return Response.json({ sid: childSid, account_sid: config.accountSid, parent_call_sid: parentSid, ...remoteFields });
    });

    const initialPool = fixture.createPool();
    const initialBudgetPool = fixture.createPool();
    try {
      const live = createSipRestartLifecycle(config, tenantId, initialPool, initialBudgetPool, keys, report, fetchImpl);
      await expect(live.saveBinding({ ...binding, startOwnerToken: '00000000-0000-4000-8000-000000000000' })).rejects.toThrow();
      expect((await session(callId)).provider_ai_ref).toBeNull();
      await live.saveBinding(binding);
      await live.saveBinding(binding);
      expect(report).toHaveBeenCalledWith('SIP_RESTART_BINDING_SAVED');
      expect(await session(callId)).toMatchObject({ provider_call_ref: parentSid, provider_ai_ref: childSid,
        ai_state: 'ACTIVE', usage_state: 'PENDING', charged_minutes: null });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await Promise.all([initialPool.end(), initialBudgetPool.end()]);
    }

    const reconcile = async () => {
      const pool = fixture.createPool();
      const budgetPool = fixture.createPool();
      try { await createSipRestartLifecycle(config, tenantId, pool, budgetPool, keys, report, fetchImpl).reconcile(); }
      finally { await Promise.all([pool.end(), budgetPool.end()]); }
    };
    await reconcile();
    expect(report).toHaveBeenCalledWith('SIP_RESTART_ACTIVE');
    expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });
    remoteFields = { status: 'completed', parent_call_sid: `CA${'4'.repeat(32)}` };
    await reconcile();
    expect(report).toHaveBeenCalledWith('SIP_RESTART_END_UNCONFIRMED');
    expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });

    remoteFields = { status: 'completed', start_time: new Date(answeredAt).toUTCString(), end_time: new Date(end).toUTCString() };
    await reconcile();
    expect(await session(callId)).toMatchObject({ ai_state: 'ENDED', usage_state: 'PENDING', charged_minutes: null });
    expect(await gate(tenantId)).toMatchObject({ state: 'IDLE' });
    expect(report).toHaveBeenCalledWith('SIP_RESTART_USAGE_PENDING');
    expect(await admit.execute({ tenantId, providerProfileRef: 'twilio-ie1', providerIncomingIdentity: `CA${'5'.repeat(32)}` }))
      .toMatchObject({ status: 'REJECTED', reason: 'USAGE_UNRESOLVED' });

    remoteFields.duration = String(seconds);
    await reconcile();
    expect(await session(callId)).toMatchObject({ ai_state: 'ENDED', usage_state: 'SETTLED', charged_minutes: minutes });
    expect(report).toHaveBeenCalledWith(`SIP_RESTART_AI_SECONDS_${seconds}`);
    expect(report).toHaveBeenCalledWith(`SIP_RESTART_CHARGED_MINUTES_${minutes}`);
    const used = async () => (await client.query('SELECT used_minutes FROM pilot_usage WHERE tenant_id=$1', [tenantId])).rows[0]?.used_minutes;
    expect(await used()).toBe(String(minutes));
    await reconcile();
    expect(report).toHaveBeenCalledWith('SIP_RESTART_FACT_REPLAY');
    expect(await used()).toBe(String(minutes));
  });
});
