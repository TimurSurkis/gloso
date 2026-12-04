import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { cleanupTenant } from '../../src/infrastructure/database/retention.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { adminHttpProcess } from '../helpers/admin-http-process.js';
import { withAdmissionFixture } from '../helpers/admission-fixtures.js';

const eventsToken = randomBytes(32).toString('hex');
const toolsToken = randomBytes(32).toString('hex');
type Backend = Awaited<ReturnType<typeof adminHttpProcess>>;

async function withMock(run: (url: string) => Promise<void>): Promise<void> {
  const server = createMockProviderServer();
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { await new Promise<void>((closed) => server.close(() => closed())); }
}

function providerRefs() {
  return { provider_call_ref: `mock-call-${randomUUID()}`, provider_ai_ref: `mock-ai-${randomUUID()}` };
}

async function event(app: Backend, route: 'admit' | 'connected' | 'complete', body: object,
  authorization = `Bearer ${eventsToken}`) {
  const response = await fetch(`${app.url}/internal/test/calls/${route}`, { method: 'POST',
    headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as { call_id?: string; [key: string]: unknown } };
}

describe('incoming mock provider call events', () => {
  it('authenticates, binds and settles the same call once across two backend processes', async () => {
    await withAdmissionFixture(async (d) => withMock(async (url) => {
      await registerAuditKey(d.client, 'current');
      const tenantId = await d.makeTenant();
      const env = { MOCK_PROVIDER_URL: url, MOCK_CALL_EVENTS_TOKEN: eventsToken, TOOLS_MOCK_TOKEN: toolsToken };
      const first = await adminHttpProcess(d.fixture, d.config, env);
      let second: Backend | undefined;
      try {
        second = await adminHttpProcess(d.fixture, d.config, env);
        await Promise.all([first.ready(), second.ready()]);
        const refs = providerRefs();
        const telephoneStart = Date.now() - 150_000;
        const admission = { ...refs, tenant_id: tenantId, occurred_at: new Date(telephoneStart).toISOString() };

        for (const authorization of [first.headers.Authorization, `Bearer ${toolsToken}`]) {
          expect(await event(first, 'admit', admission, authorization))
            .toEqual({ status: 401, body: { code: 'UNAUTHORIZED' } });
        }
        expect(await d.sessions(tenantId)).toHaveLength(0);
        const admissions = await Promise.all([event(first, 'admit', admission), event(second, 'admit', admission)]);
        expect(admissions.map(({ body }) => body.status).sort()).toEqual(['ADMISSION_REPLAY', 'ADMITTED']);
        const callId = admissions[0]!.body.call_id!;
        expect(admissions[1]!.body.call_id).toBe(callId);
        expect(JSON.stringify(admissions)).not.toContain('start_owner_token');
        expect(await d.sessions(tenantId)).toMatchObject([{ ...refs, ai_state: 'ADMITTED' }]);
        expect(await d.gate(tenantId)).toMatchObject({ state: 'BUSY', call_id: callId });

        const connected = { ...refs, call_id: callId, started_at: new Date(telephoneStart + 60_000).toISOString() };
        expect(await event(first, 'connected', { ...connected, provider_ai_ref: providerRefs().provider_ai_ref }))
          .toEqual({ status: 404, body: { code: 'CALL_UNAVAILABLE' } });
        expect(await event(first, 'connected', { ...connected, tenant_id: tenantId }))
          .toEqual({ status: 400, body: { code: 'INVALID_REQUEST' } });
        expect(await event(first, 'connected', connected)).toEqual({ status: 200, body: { status: 'APPLIED' } });
        expect(await event(second, 'connected', connected)).toEqual({ status: 200, body: { status: 'REPLAY' } });

        const complete = { ...connected, presence: 'CONNECTED', ended_at: new Date(telephoneStart + 121_000).toISOString() };
        expect(await event(first, 'complete', { ...complete, ai_seconds: null, incoming_seconds: 121 }))
          .toEqual({ status: 400, body: { code: 'INVALID_REQUEST' } });
        expect(await event(first, 'complete', { ...complete, ai_seconds: null }))
          .toEqual({ status: 200, body: { status: 'APPLIED' } });
        expect(await d.session(callId)).toMatchObject({ ai_state: 'ENDED', usage_state: 'PENDING', charged_minutes: null });
        expect(await d.gate(tenantId)).toMatchObject({ state: 'IDLE' });
        expect((await d.alerts(tenantId)).map((row) => row.code)).toEqual(['AI_DURATION_UNKNOWN']);

        const final = { ...complete, ai_seconds: 61 };
        const outcomes = await Promise.all([event(first, 'complete', final), event(second, 'complete', final)]);
        expect(outcomes.map(({ body }) => body.status).sort()).toEqual(['APPLIED', 'REPLAY']);
        expect(await event(first, 'complete', { ...final, ai_seconds: 60 }))
          .toEqual({ status: 409, body: { status: 'FINAL_CONFLICT' } });
        expect(await event(second, 'connected', connected)).toEqual({ status: 200, body: { status: 'REPLAY' } });
        expect(await d.session(callId)).toMatchObject({ ai_state: 'ENDED', usage_state: 'SETTLED', charged_minutes: 2 });
        expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '2' }]);
        first.assertSafeLogs(); second.assertSafeLogs();
      } finally { await Promise.all([first.stop(), second?.stop()]); }
    }));
  });

  it('hides disabled routes, refuses late events and never recreates cleaned-up admissions from stale input', async () => {
    await withAdmissionFixture(async (d) => withMock(async (url) => {
      await registerAuditKey(d.client, 'current');
      const tenantId = await d.makeTenant();
      const refs = providerRefs();
      const admission = { ...refs, tenant_id: tenantId, occurred_at: new Date().toISOString() };
      const disabled = await adminHttpProcess(d.fixture, d.config, { MOCK_PROVIDER_URL: url });
      try {
        await disabled.ready();
        expect(await event(disabled, 'admit', admission)).toEqual({ status: 404, body: { code: 'NOT_FOUND' } });
        expect(await d.sessions(tenantId)).toHaveLength(0);
      } finally { await disabled.stop(); }

      const app = await adminHttpProcess(d.fixture, d.config, { MOCK_PROVIDER_URL: url, MOCK_CALL_EVENTS_TOKEN: eventsToken });
      try {
        await app.ready();
        const accepted = await event(app, 'admit', admission);
        expect(accepted.body.status).toBe('ADMITTED');
        const callId = accepted.body.call_id!;
        const completed = { ...refs, call_id: callId, presence: 'NOT_CONNECTED', ended_at: new Date().toISOString() };
        expect(await event(app, 'complete', completed)).toEqual({ status: 200, body: { status: 'APPLIED' } });
        expect(await d.session(callId)).toMatchObject({ usage_state: 'SETTLED', charged_minutes: 0, audit_state: 'NONE' });

        await d.client.query(`UPDATE call_sessions SET first_seen_at=clock_timestamp()-interval '8 days',
          expires_at=clock_timestamp()-interval '2 days' WHERE call_id=$1`, [callId]);
        const unavailable = { status: 404, body: { code: 'CALL_UNAVAILABLE' } };
        expect(await event(app, 'complete', completed)).toEqual(unavailable);
        await cleanupTenant(d.client, tenantId);
        expect(await event(app, 'complete', completed)).toEqual(unavailable);
        expect(await event(app, 'admit', { ...admission, occurred_at: new Date(Date.now() - 7 * 86_400_000).toISOString() }))
          .toEqual({ status: 400, body: { code: 'ADMISSION_STALE' } });
        expect(await d.sessions(tenantId)).toHaveLength(0);
        expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '0' }]);
        app.assertSafeLogs();
      } finally { await app.stop(); }
    }));
  });

  it('reconciles an admitted call after restart when the incoming completion was lost', async () => {
    await withAdmissionFixture(async (d) => withMock(async (url) => {
      await registerAuditKey(d.client, 'current');
      const tenantId = await d.makeTenant();
      const refs = providerRefs();
      const env = { MOCK_PROVIDER_URL: url, MOCK_CALL_EVENTS_TOKEN: eventsToken };
      const start = Date.now() - 150_000;
      const first = await adminHttpProcess(d.fixture, d.config, env);
      let callId: string;
      try {
        await first.ready();
        const admitted = await event(first, 'admit', { ...refs, tenant_id: tenantId, occurred_at: new Date(start).toISOString() });
        expect(admitted.body.status).toBe('ADMITTED');
        callId = admitted.body.call_id!;
        expect(await event(first, 'connected', { ...refs, call_id: callId, started_at: new Date(start + 61_000).toISOString() }))
          .toEqual({ status: 200, body: { status: 'APPLIED' } });
      } finally { await first.stop(); }

      const metadata = await fetch(`${url}/__mock__/call-metadata`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({
          binding: { profileRef: 'mock', callRef: refs.provider_call_ref, aiRef: refs.provider_ai_ref },
          metadata: { state: 'ENDED', presence: 'CONNECTED', startedAt: start + 61_000, endedAt: start + 121_000,
            aiSeconds: 60, incomingSeconds: 121 },
        }) });
      expect(metadata.status).toBe(200);
      await metadata.body?.cancel();
      await d.client.query(`UPDATE call_sessions SET ai_deadline_at=clock_timestamp()-interval '1 second'
        WHERE call_id=$1`, [callId]);

      const restarted = await adminHttpProcess(d.fixture, d.config, env);
      try {
        await restarted.ready();
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if ((await d.session(callId)).usage_state === 'SETTLED') break;
          await delay(20);
        }
        expect(await d.session(callId)).toMatchObject({ ai_state: 'ENDED', usage_state: 'SETTLED', charged_minutes: 1 });
        expect(await d.sessions(tenantId)).toHaveLength(1);
        expect(await d.gate(tenantId)).toMatchObject({ state: 'IDLE' });
        restarted.assertSafeLogs();
      } finally { await restarted.stop(); }
    }));
  });

  it('admits only one of two distinct calls on the last pilot minute and lets it settle after expiry', async () => {
    await withAdmissionFixture(async (d) => withMock(async (url) => {
      await registerAuditKey(d.client, 'current');
      const tenantId = await d.makeTenant({ usedMinutes: 39 });
      const otherTenant = await d.makeTenant();
      const env = { MOCK_PROVIDER_URL: url, MOCK_CALL_EVENTS_TOKEN: eventsToken };
      const first = await adminHttpProcess(d.fixture, d.config, env);
      let second: Backend | undefined;
      try {
        second = await adminHttpProcess(d.fixture, d.config, env);
        await Promise.all([first.ready(), second.ready()]);
        const start = Date.now() - 90_000;
        const occurredAt = new Date(start).toISOString();
        const [left, right] = [providerRefs(), providerRefs()];
        const [a, b] = await Promise.all([
          event(first, 'admit', { ...left, tenant_id: tenantId, occurred_at: occurredAt }),
          event(second, 'admit', { ...right, tenant_id: tenantId, occurred_at: occurredAt }),
        ]);
        expect([a.body.status, b.body.status].sort()).toEqual(['ADMITTED', 'REJECTED']);
        const [winner, loser, refs] = a.body.status === 'ADMITTED' ? [a, b, left] : [b, a, right];
        expect(loser.body.reason).toBe('AI_BUSY');
        const callId = winner.body.call_id!;
        expect(await d.gate(tenantId)).toMatchObject({ state: 'BUSY', call_id: callId });

        const other = await event(second, 'admit', { ...providerRefs(), tenant_id: otherTenant, occurred_at: occurredAt });
        expect(other.body.status).toBe('ADMITTED');
        expect(await d.gate(otherTenant)).toMatchObject({ state: 'BUSY', call_id: other.body.call_id });
        const connected = { ...refs, call_id: callId, started_at: new Date(start + 1_000).toISOString() };
        expect((await event(first, 'connected', connected)).body).toEqual({ status: 'APPLIED' });

        await d.client.query(`UPDATE pilot_usage SET ends_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1`,
          [tenantId]);
        const refused = await event(second, 'admit', { ...providerRefs(), tenant_id: tenantId, occurred_at: occurredAt });
        expect(refused.body).toMatchObject({ status: 'REJECTED', reason: 'PILOT_EXPIRED' });
        expect(await d.session(callId)).toMatchObject({ ai_state: 'ACTIVE', usage_state: 'PENDING' });
        expect(await d.gate(tenantId)).toMatchObject({ state: 'BUSY', call_id: callId });

        const completed = await event(first, 'complete', { ...connected, presence: 'CONNECTED',
          ended_at: new Date(start + 61_000).toISOString(), ai_seconds: 60 });
        expect(completed.body).toEqual({ status: 'APPLIED' });
        expect(await d.session(callId)).toMatchObject({ ai_state: 'ENDED', usage_state: 'SETTLED', charged_minutes: 1 });
        expect(await d.gate(tenantId)).toMatchObject({ state: 'IDLE' });
        expect((await d.client.query('SELECT used_minutes FROM pilot_usage WHERE tenant_id=$1', [tenantId])).rows)
          .toEqual([{ used_minutes: '40' }]);
        expect(await d.gate(otherTenant)).toMatchObject({ state: 'BUSY', call_id: other.body.call_id });
      } finally { await Promise.all([first.stop(), second?.stop()]); }
    }));
  });
});
