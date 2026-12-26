import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { attachLocalTwilioMediaStreams, twilioMediaPath, twilioMediaStatusPath } from '../../src/http/twilio-media-streams.js';
import { twilioInboundPath } from '../../src/http/twilio-voice-routes.js';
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

async function bindCall(d: Fixture, binding = {
  profileRef: 'fixture', callRef: `mock-call-${randomUUID()}`, aiRef: `mock-ai-${randomUUID()}`,
}) {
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
  it('keeps usage pending after restart when the in-memory Media Streams binding is gone', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply({ type: 'CONNECTED', startedAt: d.start });
      // A restarted worker has no StreamSid evidence and must not synthesize an ENDED fact.
      await d.apply({ type: 'END_UNCONFIRMED' });
      expect(await d.session()).toMatchObject({ aiState: 'END_UNCONFIRMED', usageState: 'PENDING', chargedMinutes: null });
      expect(await gate(d)).toBe('BUSY');
      expect(await used(d)).toBe('39');
    });
  });

  it('keeps StreamSid in memory only and leaves recovery UNKNOWN until independent Twilio proof arrives', async () => {
    await withLifecycleFixture(async (d) => {
      const origin = 'https://voice.example.test';
      const accountSid = `AC${'1'.repeat(32)}`;
      const callSid = `CA${'2'.repeat(32)}`;
      const streamSid = `MZ${'3'.repeat(32)}`;
      const childCallSid = `CA${'4'.repeat(32)}`;
      const number = '+15005550111';
      const caller = '+12025550190';
      const token = randomBytes(32).toString('hex');
      const sign = (message: string) => createHmac('sha1', token).update(message).digest('base64');
      // provider_ai_ref remains the Twilio child CallSid. StreamSid is only
      // available in the live process and is never used for lifecycle recovery.
      const binding = await bindCall(d, { profileRef: 'fixture', callRef: callSid, aiRef: childCallSid });
      await d.client.query(`UPDATE tenant_config SET voice_phone=$1,voice_profile_ref='fixture',
        agent_ref='fixture-agent',agent_profile_ref='fixture',employee_phone='+15005550112',sms_profile_ref='fixture',
        schedule=$2 WHERE tenant_id=$3`, [number, { schema_version: 1,
        weekly: { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] }, exceptions: [] }, d.identity.tenantId]);
      const admission = new PgCallAdmissionRepository(d.pool, d.keys);
      const nextCall = () => admission.admit({ tenantId: d.identity.tenantId, providerProfileRef: binding.profileRef,
        providerIncomingIdentity: randomUUID() });
      const inspect = vi.fn<CallLifecyclePort['inspect']>().mockResolvedValue({ state: 'UNKNOWN' });
      const port = { inspect };
      const recovery = worker(d, port);

      const app = express();
      const server = createServer(app);
      const media = attachLocalTwilioMediaStreams(server, {
        config: { TWILIO_PUBLIC_ORIGIN: origin, TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: token },
        async admit({ callSid: incoming, to }) {
          if (incoming !== callSid || to !== number) return null;
          return { call: { ...d.identity, binding: incoming }, allowedCountries: null, expiresAt: Date.now() + 30_000 };
        },
        async synthesize() { return Buffer.from([1]); },
        async recognize() { throw new Error('UNEXPECTED_RECOGNITION'); },
        async onContactReady() { throw new Error('UNEXPECTED_CONTACT'); },
      });
      app.use(media.router);
      let socket: WebSocket | undefined;
      try {
        await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
        const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
        async function post(path: string, fields: Record<string, string>) {
          const body = new URLSearchParams({ AccountSid: accountSid, CallSid: callSid, ...fields });
          body.sort();
          const canonical = [...body].map(([key, value]) => key + value).join('');
          return fetch(`http://${host}${path}`, { method: 'POST', body,
            headers: { 'x-twilio-signature': sign(origin + path + canonical) } });
        }
        const inbound = await post(twilioInboundPath, { Direction: 'inbound', From: caller, To: number });
        expect(inbound.status).toBe(200);
        const xml = await inbound.text();
        const grant = /name="streamGrant" value="([a-f0-9]{64})"/.exec(xml)?.[1];
        const name = /name="(gloso-[a-f0-9]{32})"/.exec(xml)?.[1];
        expect(grant).toBeDefined();
        expect(name).toBeDefined();

        const callback = async (event: string, timestamp: Date) => (await post(twilioMediaStatusPath, {
          StreamSid: streamSid, StreamName: name!, StreamEvent: event, Timestamp: timestamp.toISOString(),
        })).status;
        const streamStartedAt = new Date();
        expect(await callback('stream-started', streamStartedAt)).toBe(204);
        socket = new WebSocket(`ws://${host}${twilioMediaPath}`, {
          headers: { 'x-twilio-signature': sign(`wss://voice.example.test${twilioMediaPath}`) },
        });
        await once(socket, 'open');
        socket.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
        socket.send(JSON.stringify({ event: 'start', sequenceNumber: '1', streamSid, start: {
          accountSid, callSid, streamSid, tracks: ['inbound'], customParameters: { streamGrant: grant },
          mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
        } }));
        await vi.waitFor(() => expect(media.streamTiming(callSid)?.localReadyAt).toEqual(expect.any(Number)));

        const closed = once(socket, 'close');
        socket.terminate();
        expect((await closed)[0]).toBe(1006);
        await vi.waitFor(() => expect(media.streamTiming(callSid)).toMatchObject({
          state: 'INCOMPLETE', detachReason: 'SOCKET_LOST',
        }));
        // Socket loss retains the binding briefly; stopping the runtime loses it.
        media.close();
        expect(media.streamTiming(callSid)).toBeNull();
        await recovery.runOnce();
        expect(inspect).toHaveBeenCalledExactlyOnceWith(binding);
        expect(await d.session()).toMatchObject({ aiState: 'END_UNCONFIRMED', usageState: 'PENDING', chargedMinutes: null });
        expect(await d.session().then((session) => session.aiState)).not.toBe('ENDED');
        expect(await gate(d)).toBe('BUSY');
        expect(await nextCall()).toMatchObject({ status: 'REJECTED', reason: 'AI_BUSY' });
        expect(await used(d)).toBe('39');

        const streamStoppedAt = new Date();
        expect(await callback('stream-stopped', streamStoppedAt)).toBe(403);
        expect(await callback('stream-stopped', streamStoppedAt)).toBe(403);
        await recovery.runOnce();
        expect(await gate(d)).toBe('BUSY');
        expect(await used(d)).toBe('39');
        expect(await d.session()).toMatchObject({ usageState: 'PENDING', chargedMinutes: null });

        // The metadata fixture supplies verified AI-only evidence independently of the stream callbacks.
        const evidence = { presence: 'CONNECTED', startedAt: new Date(d.end.getTime() - 61_000),
          endedAt: d.end, aiSeconds: 61 } as const;
        inspect.mockResolvedValue({ state: 'ENDED', ...evidence });
        await recovery.runOnce();
        expect(await d.session()).toMatchObject({ aiState: 'ENDED', usageState: 'SETTLED', chargedMinutes: 2 });
        expect(await gate(d)).toBe('IDLE');
        expect(await d.useCase.execute(d.identity, { type: 'ENDED', ...evidence }, d.permit, binding))
          .toEqual({ status: 'REPLAY' });
        expect(await used(d)).toBe('41');
        expect((await d.audit()).payload.chargedMinutes).toBe(2);
      } finally {
        media.close();
        socket?.terminate();
        await new Promise<void>((done) => server.close(() => done()));
      }
    });
  });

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
