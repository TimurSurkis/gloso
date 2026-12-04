import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { HttpMockCallLifecyclePort } from '../../src/infrastructure/mock-call-lifecycle-port.js';
import type { MockCallMetadata } from '../../src/infrastructure/mock-call-lifecycle-port.js';
import { PgCallAdmissionRepository } from '../../src/infrastructure/database/call-admission-repository.js';
import { PgCallLifecycleRepository } from '../../src/infrastructure/database/call-lifecycle-repository.js';
import { ApplyAiFacts } from '../../src/modules/calls/application/apply-ai-facts.js';
import { ReconcileCallLifecycle } from '../../src/modules/calls/application/reconcile-call-lifecycle.js';
import type { CallLifecyclePort } from '../../src/modules/calls/application/reconcile-call-lifecycle.js';
import { withLifecycleFixture } from '../helpers/lifecycle-fixtures.js';
import { adminHttpProcess } from '../helpers/admin-http-process.js';

type Fixture = Parameters<Parameters<typeof withLifecycleFixture>[0]>[0];

async function bindCall(d: Fixture) {
  const binding = { profileRef: 'fixture', callRef: `mock-call-${randomUUID()}`, aiRef: `mock-ai-${randomUUID()}` };
  await d.client.query(`UPDATE call_sessions SET provider_call_ref=$1,provider_ai_ref=$2,
    ai_deadline_at=clock_timestamp()-interval '1 second' WHERE call_id=$3`,
  [binding.callRef, binding.aiRef, d.identity.callId]);
  return binding;
}

async function withMock(run: (base: string) => Promise<void>): Promise<void> {
  const server = createMockProviderServer();
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { await new Promise<void>((closed) => server.close(() => closed())); }
}

async function setMetadata(base: string, binding: Awaited<ReturnType<typeof bindCall>>,
  metadata: MockCallMetadata): Promise<void> {
  const response = await fetch(`${base}/__mock__/call-metadata`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ binding, metadata }) });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

function worker(d: Fixture, provider: CallLifecyclePort, pool = d.pool): ReconcileCallLifecycle {
  const repository = new PgCallLifecycleRepository(pool, d.codec);
  return new ReconcileCallLifecycle(repository, provider, new ApplyAiFacts(repository), async () => d.permit);
}

async function gate(d: Fixture): Promise<string> {
  return (await d.client.query<{ state: string }>('SELECT state FROM call_gates')).rows[0]!.state;
}

async function used(d: Fixture): Promise<string> {
  return (await d.client.query<{ used: string }>('SELECT used_minutes::text AS used FROM pilot_usage')).rows[0]!.used;
}

describe('mock metadata-only recovery of lost AI completion (D-079/D-080)', () => {
  it('keeps capacity on an active or unknown end, then leaves known end with unproven duration unsettled', async () => {
    await withLifecycleFixture(async (d) => withMock(async (base) => {
      const binding = await bindCall(d);
      await d.client.query(`UPDATE tenant_config SET voice_phone='+15005550111',voice_profile_ref='fixture',
        agent_ref='fixture-agent',agent_profile_ref='fixture',employee_phone='+15005550112',sms_profile_ref='fixture',
        schedule=$1`, [{ schema_version: 1, weekly: { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] },
        exceptions: [] }]);
      const admission = new PgCallAdmissionRepository(d.pool, d.keys);
      const nextCall = () => admission.admit({ tenantId: d.identity.tenantId, providerProfileRef: 'fixture',
        providerIncomingIdentity: randomUUID() });
      const recovery = worker(d, new HttpMockCallLifecyclePort(base));
      await setMetadata(base, binding, { state: 'ACTIVE' });
      await recovery.runOnce();
      expect((await d.session()).aiState).toBe('ADMITTED');
      expect(await gate(d)).toBe('BUSY');
      expect(await nextCall()).toMatchObject({ status: 'REJECTED', reason: 'AI_BUSY' });
      expect((await d.session()).aiState).toBe('ADMITTED');

      await setMetadata(base, binding, { state: 'UNKNOWN' });
      await recovery.runOnce();
      await recovery.runOnce();
      expect(await d.session()).toMatchObject({ aiState: 'END_UNCONFIRMED', usageState: 'PENDING', chargedMinutes: null });
      expect(await gate(d)).toBe('BUSY');
      expect(await used(d)).toBe('39');

      const endedAt = d.end.getTime();
      const final = { state: 'ENDED', presence: 'CONNECTED', startedAt: endedAt - 61_000,
        endedAt, incomingSeconds: 121 } as const;
      await setMetadata(base, binding, { ...final, aiSeconds: null });
      await recovery.runOnce();
      expect(await d.session()).toMatchObject({ aiState: 'ENDED', usageState: 'PENDING', chargedMinutes: null });
      expect(await gate(d)).toBe('IDLE');
      expect(await nextCall()).toMatchObject({ status: 'REJECTED', reason: 'USAGE_UNRESOLVED' });
      expect(await used(d)).toBe('39');
      expect((await d.audit()).payload.chargedMinutes).toBeNull();
      expect((await d.client.query('SELECT code FROM technical_alerts ORDER BY code')).rows)
        .toEqual([{ code: 'AI_DURATION_UNKNOWN' }, { code: 'AI_END_UNCONFIRMED' }]);

      // The mock survives backend restart and exposes the final AI-only seconds.
      await setMetadata(base, binding, { ...final, aiSeconds: 61 });
      const app = await adminHttpProcess(d.fixture, d.config, { MOCK_PROVIDER_URL: base });
      try {
        await app.ready();
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if ((await d.session()).usageState === 'SETTLED') break;
          await delay(20);
        }
        expect(await d.session()).toMatchObject({ usageState: 'SETTLED', chargedMinutes: 2, expiresAt: d.expiresAt });
        expect(await used(d)).toBe('41');
        expect((await d.audit()).payload.chargedMinutes).toBe(2);
        app.assertSafeLogs();
      } finally { await app.stop(); }
    }));
  });

  it.each([0, 1, 60, 61])('charges %s verified AI seconds once across concurrent scans', async (aiSeconds) => {
    await withLifecycleFixture(async (d) => withMock(async (base) => {
      const binding = await bindCall(d);
      const endedAt = d.end.getTime();
      await setMetadata(base, binding, { state: 'ENDED', presence: 'CONNECTED', aiSeconds,
        startedAt: endedAt - aiSeconds * 1_000, endedAt, incomingSeconds: aiSeconds + (aiSeconds === 60 ? 61 : 60) });
      const port = new HttpMockCallLifecyclePort(base);
      await Promise.all([worker(d, port).runOnce(), worker(d, port, d.fixture.createPool()).runOnce()]);
      const expected = Math.ceil(aiSeconds / 60);
      expect(await used(d)).toBe(String(39 + expected));
      expect(await d.session()).toMatchObject({ usageState: 'SETTLED', chargedMinutes: expected });
      expect((await d.audit()).payload.chargedMinutes).toBe(expected);
    }));
  });

  it('records proven absence of AI as zero even when the telephone call has a duration', async () => {
    await withLifecycleFixture(async (d) => withMock(async (base) => {
      const binding = await bindCall(d);
      await setMetadata(base, binding, { state: 'ENDED', presence: 'NOT_CONNECTED', endedAt: d.end.getTime(),
        incomingSeconds: 61 });
      await worker(d, new HttpMockCallLifecyclePort(base)).runOnce();
      expect(await d.session()).toMatchObject({ aiPresence: 'NOT_CONNECTED', usageState: 'SETTLED', chargedMinutes: 0, auditState: 'NONE' });
      expect(await used(d)).toBe('39');
      expect(await gate(d)).toBe('IDLE');
    }));
  });

  it('ignores a result for a changed binding and does not inspect an expired or removed session', async () => {
    await withLifecycleFixture(async (d) => withMock(async (base) => {
      const binding = await bindCall(d);
      await setMetadata(base, binding, { state: 'ENDED', presence: 'NOT_CONNECTED', endedAt: d.end.getTime() });
      const port = new HttpMockCallLifecyclePort(base);
      let inspections = 0;
      const recovery = worker(d, { async inspect(target) {
        inspections += 1;
        const observation = await port.inspect(target);
        await d.client.query('UPDATE call_sessions SET provider_ai_ref=$1 WHERE call_id=$2',
          [`mock-ai-${randomUUID()}`, d.identity.callId]);
        return observation;
      } });
      await recovery.runOnce();
      expect(await d.session()).toMatchObject({ aiState: 'ADMITTED', usageState: 'PENDING', chargedMinutes: null });
      expect(await gate(d)).toBe('BUSY');
      await d.client.query(`UPDATE call_sessions SET expires_at=clock_timestamp()-interval '1 second'`);
      await recovery.runOnce();
      await d.client.query(`UPDATE call_gates SET state='IDLE',call_id=NULL,lease_until=NULL`);
      await d.client.query('DELETE FROM call_sessions');
      await recovery.runOnce();
      expect(inspections).toBe(1);
      expect(await used(d)).toBe('39');
      expect((await d.client.query('SELECT 1 FROM call_sessions')).rows).toEqual([]);
    }));
  });
});
