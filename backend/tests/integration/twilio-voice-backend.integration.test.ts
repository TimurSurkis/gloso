import { fork } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { readConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createMediaStreamsAdmission } from '../../src/http/twilio-media-admission.js';
import { attachLocalTwilioMediaStreams, twilioMediaPath, twilioMediaStatusPath } from '../../src/http/twilio-media-streams.js';
import type { TwilioVoiceDependencies } from '../../src/http/twilio-voice-routes.js';
import { toolsFinishPath, twilioInboundPath, twilioProgressPath, twilioToolTransportVerifier } from '../../src/http/twilio-voice-routes.js';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { AuditBudgetStore, registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { PgCallLifecycleRepository } from '../../src/infrastructure/database/call-lifecycle-repository.js';
import { PgCallOperationRepository } from '../../src/infrastructure/database/call-operation-repository.js';
import { PgPilotAdministrationRepository } from '../../src/infrastructure/database/pilot-administration-repository.js';
import { PgTwilioVoiceRepository } from '../../src/infrastructure/database/twilio-voice-repository.js';
import { PgCallContextResolver } from '../../src/infrastructure/pg-call-context-resolver.js';
import { HmacRelayToken } from '../../src/infrastructure/relay-token.js';
import { stagingSmsTimeoutFetch, TwilioSmsPort, twilioSmsProfile } from '../../src/infrastructure/twilio-sms-port.js';
import { TwilioVoiceApi, twilioVoiceProfile } from '../../src/infrastructure/twilio-voice-api.js';
import { WarsawPilotCalendar } from '../../src/infrastructure/warsaw-pilot.js';
import { ManagePilot } from '../../src/modules/access/application/manage-pilot.js';
import { ApplyAiFacts } from '../../src/modules/calls/application/apply-ai-facts.js';
import { AuthorizeOperation, ClaimOperation, FinalizeOperation } from '../../src/modules/calls/application/manage-operation.js';
import { ReconcileCallLifecycle } from '../../src/modules/calls/application/reconcile-call-lifecycle.js';
import { RecoverUnboundVoice } from '../../src/modules/calls/application/recover-unbound-voice.js';
import { DispatchRelay } from '../../src/modules/relay/application/dispatch-relay.js';
import { withAdmissionFixture } from '../helpers/admission-fixtures.js';
import { mediaPeer, streamSid } from '../helpers/signed-media-stream.js';

const sipEnv = {
  NODE_ENV: 'test', PROVIDER_MODE: 'twilio', ADMIN_API_TOKEN: '1'.repeat(64),
  TWILIO_PUBLIC_ORIGIN: 'https://voice.example', TWILIO_ACCOUNT_SID: `AC${'2'.repeat(32)}`,
  TWILIO_AUTH_TOKEN: '3'.repeat(32), TWILIO_VOICE_NUMBER: '+15005550001', TWILIO_TEST_CALLER_NUMBER: '+48500111222',
  TWILIO_SECOND_TEST_CALLER_NUMBER: '+15005550003',
  ELEVENLABS_SIP_USERNAME: 'voice-test', ELEVENLABS_SIP_PASSWORD: 'a&"<', ELEVENLABS_TOOLS_TOKEN: '4'.repeat(64),
  TWILIO_API_KEY_SID: `SK${'1'.repeat(32)}`, TWILIO_API_KEY_SECRET: '9'.repeat(32),
  TWILIO_MESSAGING_SERVICE_SID: `MG${'1'.repeat(32)}`, TWILIO_SMS_TEST_RECIPIENT: '+48500111222',
};
const config = readConfig(sipEnv);

it('keeps legacy Twilio routes fail-closed when Media Streams is selected', async () => {
  const mediaConfig = readConfig({ NODE_ENV: 'test', PROVIDER_MODE: 'twilio', VOICE_RUNTIME: 'media-streams',
    ADMIN_API_TOKEN: '1'.repeat(64), TWILIO_PUBLIC_ORIGIN: 'https://voice.example',
    TWILIO_ACCOUNT_SID: `AC${'2'.repeat(32)}`, TWILIO_AUTH_TOKEN: '3'.repeat(32),
    TWILIO_VOICE_NUMBER: '+15005550001', TWILIO_TEST_CALLER_NUMBER: '+15005550002' });
  const server = createApp({ config: mediaConfig, isReady: () => true, reportInternalError: vi.fn(),
    twilioVoice: { config: mediaConfig.twilioVoice } as TwilioVoiceDependencies }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const path of [twilioInboundPath, twilioProgressPath, toolsFinishPath]) {
      const response = await fetch(origin + path, { method: 'POST' });
      expect(response.status, path).toBe(503);
      await response.body?.cancel();
    }
  } finally { await new Promise<void>((done) => server.close(() => done())); }
});

it('discovers a unique dialed child after missing all callbacks and keeps an absent child unresolved', async () => {
  await withAdmissionFixture(async ({ makeTenant, admit, client, pool, fixture, sessions, gate, keys }) => {
    const tenantId = await makeTenant();
    await client.query('UPDATE tenant_config SET voice_profile_ref=$1 WHERE tenant_id=$2', [twilioVoiceProfile, tenantId]);
    await registerAuditKey(client, keys.writerId('audit'));
    const occurredAt = new Date();
    const binding = { profileRef: twilioVoiceProfile, callRef: parent, aiRef: null };
    const admitted = await admit.execute({ tenantId, providerProfileRef: twilioVoiceProfile, providerIncomingIdentity: parent },
      { binding, occurredAt, expectedVoiceNumber: voice.TWILIO_VOICE_NUMBER });
    expect(admitted.status).toBe('ADMITTED');
    let remotePage: unknown[] = [];
    const providerFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith(`Calls.json?ParentCallSid=${parent}&PageSize=2`))
        return Response.json({ calls: remotePage, next_page_uri: null });
      expect(String(url)).toContain(`/Calls/${child}.json`);
      return Response.json({ sid: child, parent_call_sid: parent, account_sid: voice.TWILIO_ACCOUNT_SID, direction: 'outbound-dial',
        status: 'no-answer', duration: null });
    });
    const api = new TwilioVoiceApi(voice.TWILIO_ACCOUNT_SID, voice.TWILIO_AUTH_TOKEN, providerFetch);
    const repository = new PgTwilioVoiceRepository(pool, keys);
    const lifecycle = new PgCallLifecycleRepository(pool, new AesGcmAuditCodec(keys), twilioVoiceProfile);
    const apply = new ApplyAiFacts(lifecycle);
    const budget = new AuditBudgetStore(fixture.createPool());
    const reserve = () => budget.reserve(keys.writerId('audit'), 3);
    const recover = () => new RecoverUnboundVoice(repository, api, apply, reserve).runOnce();
    await client.query("UPDATE call_sessions SET ai_deadline_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1", [tenantId]);
    await recover();
    expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });
    expect((await sessions(tenantId))[0]).toMatchObject({ ai_state: 'END_UNCONFIRMED', usage_state: 'PENDING', charged_minutes: null });

    const leg = { sid: child, parent_call_sid: parent, account_sid: voice.TWILIO_ACCOUNT_SID,
      direction: 'outbound-dial', date_created: new Date().toUTCString() };
    remotePage = [leg, { ...leg, sid: `CA${'8'.repeat(32)}` }];
    await recover();
    expect((await sessions(tenantId))[0].provider_ai_ref).toBeNull();
    remotePage = [leg];
    await recover();
    await new ReconcileCallLifecycle(lifecycle, api, apply, reserve).runOnce();
    expect((await sessions(tenantId))[0]).toMatchObject({ ai_state: 'ENDED', ai_presence: 'NOT_CONNECTED',
      usage_state: 'SETTLED', charged_minutes: 0 });
    expect(await gate(tenantId)).toMatchObject({ state: 'IDLE' });
  });
});
const voice = config.twilioVoice!;
const parent = `CA${'5'.repeat(32)}`;
const child = `CA${'6'.repeat(32)}`;
const competingParent = `CA${'7'.repeat(32)}`;
const inactivePilotParent = `CA${'9'.repeat(32)}`;

function signedPost(port: number, route: typeof voice, path: string, fields: Record<string, string>) {
  const body = new URLSearchParams(fields);
  body.sort();
  const hmac = createHmac('sha1', route.TWILIO_AUTH_TOKEN).update(route.TWILIO_PUBLIC_ORIGIN + path);
  for (const [key, value] of body) hmac.update(key).update(value);
  return fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body,
    headers: { 'x-twilio-signature': hmac.digest('base64') } });
}

it('after SIGKILL clears the Media Streams call gate only with journal proof and leaves usage pending', async () => {
  await withAdmissionFixture(async ({ makeTenant, client, fixture, sessions, gate, alerts, config: keyring, keys }) => {
    const tenantId = await makeTenant({ usedMinutes: 5 });
    await client.query('UPDATE tenant_config SET voice_profile_ref=$1 WHERE tenant_id=$2', [twilioVoiceProfile, tenantId]);
    await registerAuditKey(client, keys.writerId('audit'));
    const nextParent = `CA${'8'.repeat(32)}`;
    let journal: unknown[] = [];
    let journalReads = 0;
    const provider = createServer((req, res) => {
      if (req.url?.endsWith(`/${parent}/Events.json?PageSize=20`)) {
        journalReads += 1;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ events: journal, next_page_uri: null }));
        return;
      }
      const sid = req.url?.match(/\/(CA[a-f0-9]{32})\.json$/)?.[1];
      if (sid !== parent && sid !== competingParent && sid !== nextParent) { res.writeHead(404).end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ sid, account_sid: voice.TWILIO_ACCOUNT_SID, parent_call_sid: null,
        direction: 'inbound', status: 'in-progress', date_created: new Date().toISOString(),
        from: voice.TWILIO_TEST_CALLER_NUMBER, to: voice.TWILIO_VOICE_NUMBER }));
    });
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const workers: { child: ReturnType<typeof fork>; exited: Promise<unknown[]> }[] = [];
    async function startWorker() {
      const child = fork(fileURLToPath(new URL('../helpers/media-streams-worker.ts', import.meta.url)), [], {
        execArgv: ['--import', 'tsx'],
        env: {
          PATH: process.env.PATH, NODE_ENV: 'test', PROVIDER_MODE: 'twilio', VOICE_RUNTIME: 'media-streams',
          ADMIN_API_TOKEN: '1'.repeat(64), TWILIO_ACCOUNT_SID: voice.TWILIO_ACCOUNT_SID,
          TWILIO_AUTH_TOKEN: voice.TWILIO_AUTH_TOKEN, TWILIO_PUBLIC_ORIGIN: voice.TWILIO_PUBLIC_ORIGIN,
          TWILIO_VOICE_NUMBER: voice.TWILIO_VOICE_NUMBER, TWILIO_TEST_CALLER_NUMBER: voice.TWILIO_TEST_CALLER_NUMBER,
          TEST_DATABASE_NAME: fixture.databaseName, TEST_DATABASE_SOCKET: fixture.socketDirectory,
          TEST_KEYRING: JSON.stringify(keyring),
          TEST_TWILIO_ORIGIN: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
        },
      });
      const exited = once(child, 'exit');
      workers.push({ child, exited });
      const port = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(10_000) }).then(([value]) => value as number),
        exited.then(() => { throw new Error('MEDIA_TEST_WORKER_EXITED'); }),
      ]);
      return { child, exited, port };
    }
    const inbound = (port: number, sid: string) => signedPost(port, voice, twilioInboundPath, {
      AccountSid: voice.TWILIO_ACCOUNT_SID, CallSid: sid, Direction: 'inbound',
      From: voice.TWILIO_TEST_CALLER_NUMBER, To: voice.TWILIO_VOICE_NUMBER,
    });
    let socket: WebSocket | undefined;
    try {
      const first = await startWorker();
      const response = await inbound(first.port, parent);
      expect(response.status).toBe(200);
      const xml = await response.text();
      const grant = /name="streamGrant" value="([a-f0-9]{64})"/.exec(xml)?.[1];
      const name = /<Stream [^>]*\bname="([^"]+)"/.exec(xml)?.[1];
      expect(grant).toBeDefined();
      expect(name).toBeDefined();
      const startedAt = new Date();
      const callback = (port: number, event: string) => signedPost(port, voice, twilioMediaStatusPath, {
        AccountSid: voice.TWILIO_ACCOUNT_SID, CallSid: parent, StreamSid: streamSid, StreamName: name!,
        StreamEvent: event, Timestamp: (event === 'stream-started' ? startedAt : new Date()).toISOString(),
      });
      socket = new WebSocket(`ws://127.0.0.1:${first.port}${twilioMediaPath}`, { headers: {
        'x-twilio-signature': createHmac('sha1', voice.TWILIO_AUTH_TOKEN)
          .update(`${voice.TWILIO_PUBLIC_ORIGIN.replace(/^https:/, 'wss:')}${twilioMediaPath}`).digest('base64'),
      } });
      const peer = mediaPeer(socket);
      await once(socket, 'open');
      peer.start(grant!, streamSid, voice.TWILIO_ACCOUNT_SID, parent);
      await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
      expect(await sessions(tenantId)).toMatchObject([{ ai_state: 'ACTIVE', ai_presence: 'CONNECTED',
        provider_ai_ref: streamSid, media_stream_name: name,
        media_status_url: `${voice.TWILIO_PUBLIC_ORIGIN}${twilioMediaStatusPath}` }]);
      expect((await callback(first.port, 'stream-started')).status).toBe(204);

      const closed = once(socket, 'close');
      first.child.kill('SIGKILL');
      expect(await first.exited).toEqual([null, 'SIGKILL']);
      expect((await closed)[0]).toBe(1006);
      expect(await sessions(tenantId)).toMatchObject([{ ai_state: 'ACTIVE', usage_state: 'PENDING' }]);

      const restarted = await startWorker();
      expect((await callback(restarted.port, 'stream-stopped')).status).toBe(403);
      const stoppedAt = new Date();
      // Move only the stored deadline in the isolated database instead of waiting three minutes.
      await client.query("UPDATE call_sessions SET ai_deadline_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1", [tenantId]);
      async function reconcile() {
        const reply = once(restarted.child, 'message', { signal: AbortSignal.timeout(5_000) });
        restarted.child.send('reconcile');
        expect((await reply)[0]).toBe('reconciled');
      }
      await reconcile();
      expect(journalReads).toBe(1);
      const next = await inbound(restarted.port, competingParent);
      expect(next.status).toBe(503);
      expect(await next.text()).toBe('');
      const rows = await sessions(tenantId);
      expect(rows).toMatchObject([
        { ai_state: 'END_UNCONFIRMED', ai_presence: 'CONNECTED', usage_state: 'PENDING', charged_minutes: null },
        { ai_state: 'REJECTED', charged_minutes: null },
      ]);
      expect(await gate(tenantId)).toMatchObject({ state: 'BUSY', call_id: rows[0].call_id });
      expect(await alerts(tenantId)).toMatchObject([{ category: 'AI_RECOVERY_REQUIRED', code: 'AI_END_UNCONFIRMED' }]);

      const event = (kind: string, timestamp: Date) => ({
        request: { url: `${voice.TWILIO_PUBLIC_ORIGIN}${twilioMediaStatusPath}`, method: 'POST', parameters: {
          account_sid: voice.TWILIO_ACCOUNT_SID, call_sid: parent, stream_sid: streamSid,
          stream_name: name, stream_event: kind, timestamp: timestamp.toISOString(),
        } }, response: { response_code: 503 },
      });
      journal = [event('stream-started', startedAt), event('stream-stopped', stoppedAt)];
      await reconcile();
      expect(journalReads).toBe(2);
      expect(await sessions(tenantId)).toMatchObject([
        { ai_state: 'ENDED', ai_presence: 'CONNECTED', usage_state: 'PENDING', charged_minutes: null },
        { ai_state: 'REJECTED', charged_minutes: null },
      ]);
      expect(await gate(tenantId)).toMatchObject({ state: 'IDLE', call_id: null });
      expect(await alerts(tenantId)).toMatchObject([
        { category: 'AI_RECOVERY_REQUIRED', code: 'AI_END_UNCONFIRMED' },
        { category: 'USAGE_UNRESOLVED', code: 'AI_DURATION_UNKNOWN' },
      ]);
      expect((await client.query('SELECT used_minutes::text FROM pilot_usage WHERE tenant_id=$1', [tenantId])).rows[0])
        .toEqual({ used_minutes: '5' });
      await reconcile();
      expect(journalReads).toBe(2);
      // An idle gate does not override the fail-closed pilot usage check.
      expect((await inbound(restarted.port, nextParent)).status).toBe(503);
      expect(await gate(tenantId)).toMatchObject({ state: 'IDLE', call_id: null });
    } finally {
      socket?.terminate();
      for (const { child } of workers) if (child.connected) child.disconnect();
      await Promise.all(workers.map(({ exited }) => exited));
      await new Promise<void>((done) => provider.close(() => done()));
    }
  });
});

it('routes two workshops in one server and isolates a paused Media Streams workshop through a restart', async () => {
  await withAdmissionFixture(async ({ makeTenant, admit, client, pool, fixture, sessions, gate, keys }) => {
    const sipTenant = await makeTenant();
    const mediaTenant = await makeTenant({ usedMinutes: 5 });
    await client.query('UPDATE tenant_config SET voice_profile_ref=$1 WHERE tenant_id IN ($2, $3)',
      [twilioVoiceProfile, sipTenant, mediaTenant]);
    await registerAuditKey(client, keys.writerId('audit'));
    const mediaNumber = '+15005550002';
    const mixedConfig = readConfig({ ...sipEnv, TWILIO_MEDIA_STREAMS_TEST_NUMBER: mediaNumber });
    const mixedVoice = mixedConfig.twilioVoice!;
    const mediaCall = `CA${'a'.repeat(32)}`;
    const pausedCall = `CA${'b'.repeat(32)}`;
    const nextCall = `CA${'c'.repeat(32)}`;
    const destinations = new Map([
      [parent, voice.TWILIO_VOICE_NUMBER],
      [mediaCall, mediaNumber],
      [pausedCall, mediaNumber],
      [nextCall, mediaNumber],
    ]);
    const api = new TwilioVoiceApi(voice.TWILIO_ACCOUNT_SID, voice.TWILIO_AUTH_TOKEN, async (url) => {
      const sid = String(url).match(/\/(CA[a-f0-9]{32})\.json$/)?.[1];
      return Response.json({ sid, account_sid: voice.TWILIO_ACCOUNT_SID, parent_call_sid: null,
        direction: 'inbound', status: 'in-progress', date_created: new Date().toISOString(),
        from: voice.TWILIO_TEST_CALLER_NUMBER, to: destinations.get(sid ?? '') });
    });
    const repository = new PgTwilioVoiceRepository(pool, keys);
    const apply = new ApplyAiFacts(new PgCallLifecycleRepository(pool, new AesGcmAuditCodec(keys), twilioVoiceProfile));
    const budget = new AuditBudgetStore(fixture.createPool());
    const reserve = () => budget.reserve(keys.writerId('audit'), 3);
    const dependencies = { api, repository, admit, apply, reserve };
    const admission = vi.spyOn(admit, 'execute');
    const isReady = () => true;
    const onContactReady = vi.fn(async () => {});
    function createMixedServer(lifecycle: ApplyAiFacts) {
      const router = Router();
      const server = createServer(createApp({ config: mixedConfig, isReady, reportInternalError: vi.fn(),
        twilioVoice: { ...dependencies, apply: lifecycle, config: mixedVoice }, twilioMediaStreams: router }));
      const transport = attachLocalTwilioMediaStreams(server, {
        config: mixedVoice, admit: createMediaStreamsAdmission({ ...dependencies, config: mixedVoice }, isReady),
        recognize: async () => 'Tak.', synthesize: async () => Buffer.from([1]), onContactReady,
        async onReady(context, startedAt, stream) {
          const binding = await repository.bindMediaStream(context, context.callSid, context.streamSid, stream);
          if (binding === null) throw new Error('TEST_STREAM_NOT_BOUND');
          await lifecycle.execute({ tenantId: context.tenantId, callId: context.callId },
            { type: 'CONNECTED', startedAt }, await reserve(), binding);
        },
        async onUnconfirmedEnd({ tenantId, callId }) {
          await lifecycle.execute({ tenantId, callId }, { type: 'END_UNCONFIRMED' }, await reserve());
        },
        async onStreamStopped({ tenantId, callId }, endedAt) {
          await lifecycle.execute({ tenantId, callId }, { type: 'ENDED', presence: 'UNKNOWN', endedAt }, await reserve());
        },
      });
      router.use(transport.router);
      return { server, transport };
    }
    const { server: mixedServer, transport: media } = createMixedServer(apply);
    const sipOnlyServer = createServer(createApp({ config: mixedConfig, isReady, reportInternalError: vi.fn(),
      twilioVoice: { ...dependencies, config: mixedVoice } }));
    let socket: WebSocket | undefined;
    let restarted: ReturnType<typeof createMixedServer> | undefined;
    try {
      const listening = once(mixedServer, 'listening');
      mixedServer.listen(0, '127.0.0.1');
      await listening;
      const port = (mixedServer.address() as AddressInfo).port;
      function inbound(port: number, call: string, to = mediaNumber) {
        return signedPost(port, mixedVoice, twilioInboundPath, { AccountSid: mixedVoice.TWILIO_ACCOUNT_SID, CallSid: call, Direction: 'inbound',
          From: mixedVoice.TWILIO_TEST_CALLER_NUMBER, To: to });
      }
      for (const to of [mediaNumber, voice.TWILIO_VOICE_NUMBER]) {
        const forged = await signedPost(port, { ...mixedVoice, TWILIO_AUTH_TOKEN: '0'.repeat(32) }, twilioInboundPath,
          { AccountSid: mixedVoice.TWILIO_ACCOUNT_SID, CallSid: mediaCall, Direction: 'inbound',
            From: mixedVoice.TWILIO_TEST_CALLER_NUMBER, To: to });
        expect(forged.status).toBe(403);
      }
      expect((await inbound(port, parent, '+15005550999')).status).toBe(403);
      expect((await inbound(port, mediaCall, voice.TWILIO_VOICE_NUMBER)).status).toBe(503);
      expect(admission).not.toHaveBeenCalled();
      const active = await inbound(port, mediaCall);
      expect(active.status).toBe(200);
      const xml = await active.text();
      const grant = /name="streamGrant" value="([a-f0-9]{64})"/.exec(xml)?.[1];
      const streamName = /<Stream [^>]*\bname="([^"]+)"/.exec(xml)?.[1];
      expect(grant).toBeDefined();
      expect(streamName).toBeDefined();
      const [admittedMedia] = await sessions(mediaTenant);
      expect(admittedMedia).toMatchObject({ ai_state: 'ADMITTED', voice_runtime: 'media-streams' });
      expect(await repository.issueCorrelation(admittedMedia.call_id, admittedMedia.start_owner_token)).toBeNull();
      socket = new WebSocket(`ws://127.0.0.1:${port}${twilioMediaPath}`, { headers: {
        'x-twilio-signature': createHmac('sha1', mixedVoice.TWILIO_AUTH_TOKEN)
          .update(`${mixedVoice.TWILIO_PUBLIC_ORIGIN.replace(/^https:/, 'wss:')}${twilioMediaPath}`).digest('base64'),
      } });
      const peer = mediaPeer(socket);
      await once(socket, 'open');
      peer.start(grant!, streamSid, mixedVoice.TWILIO_ACCOUNT_SID, mediaCall);
      await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
      await vi.waitFor(async () => expect(await sessions(mediaTenant)).toMatchObject([{ ai_state: 'ACTIVE' }]));
      function streamStatus(port: number, event: 'stream-started' | 'stream-stopped') {
        return signedPost(port, mixedVoice, twilioMediaStatusPath, { AccountSid: mixedVoice.TWILIO_ACCOUNT_SID,
          CallSid: mediaCall, StreamSid: streamSid, StreamName: streamName!, StreamEvent: event,
          Timestamp: new Date().toISOString() });
      }
      expect((await streamStatus(port, 'stream-started')).status).toBe(204);

      const pilot = new ManagePilot(new PgPilotAdministrationRepository(pool, new WarsawPilotCalendar()));
      const version = (await client.query<{ version: string }>(
        'SELECT config_version::text AS version FROM tenant_config WHERE tenant_id=$1', [mediaTenant])).rows[0]!.version;
      expect(await pilot.setPaused(mediaTenant, { expected_config_version: version, paused: true }))
        .toMatchObject({ paused: true });

      for (const status of ['REJECTED', 'ADMISSION_REPLAY']) {
        const rejected = await inbound(port, pausedCall);
        expect(rejected.status).toBe(503);
        expect(await rejected.text()).toBe('');
        expect(await admission.mock.results.at(-1)?.value).toMatchObject(status === 'REJECTED'
          ? { status, reason: 'ADMIN_PAUSED' } : { status, aiState: 'REJECTED' });
      }
      peer.acknowledge(peer.marks[0]!);
      peer.sayYes();
      await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
      expect(socket.readyState).toBe(WebSocket.OPEN);

      const sip = await inbound(port, parent, voice.TWILIO_VOICE_NUMBER);
      expect(sip.status).toBe(200);
      expect(await sip.text()).toContain('<Sip ');
      expect(await (await inbound(port, parent)).text()).toBe('<Response><Hangup/></Response>');

      expect(await sessions(sipTenant)).toMatchObject([{ ai_state: 'ADMITTED', provider_call_ref: parent, voice_runtime: 'sip' }]);
      expect(await sessions(mediaTenant)).toMatchObject([
        { ai_state: 'ACTIVE', provider_call_ref: mediaCall, charged_minutes: null },
        { ai_state: 'REJECTED', provider_call_ref: null, charged_minutes: null },
      ]);

      const detached = once(socket, 'close');
      socket.terminate();
      await detached;
      await vi.waitFor(async () => expect((await sessions(mediaTenant))[0]).toMatchObject({
        ai_state: 'END_UNCONFIRMED', ai_presence: 'CONNECTED', usage_state: 'PENDING', charged_minutes: null,
      }));
      const findDialedChild = vi.fn(async () => null);
      await new RecoverUnboundVoice(repository, { findDialedChild }, apply, reserve).runOnce();
      expect(findDialedChild.mock.calls).toEqual([[parent]]);
      expect(await repository.bindProgress(mediaCall, child, new Date())).toBeNull();
      expect((await sessions(mediaTenant))[0].provider_ai_ref).toBe(streamSid);
      media.close();
      await new Promise<void>((done) => mixedServer.close(() => done()));

      const restartedLifecycle = new PgCallLifecycleRepository(fixture.createPool(), new AesGcmAuditCodec(keys), twilioVoiceProfile);
      restarted = createMixedServer(new ApplyAiFacts(restartedLifecycle));
      const listeningAgain = once(restarted.server, 'listening');
      restarted.server.listen(0, '127.0.0.1');
      await listeningAgain;
      const restartedPort = (restarted.server.address() as AddressInfo).port;
      expect((await streamStatus(restartedPort, 'stream-stopped')).status).toBe(403);

      const pausedVersion = (await client.query<{ version: string }>(
        'SELECT config_version::text AS version FROM tenant_config WHERE tenant_id=$1', [mediaTenant])).rows[0]!.version;
      expect(await pilot.setPaused(mediaTenant, { expected_config_version: pausedVersion, paused: false }))
        .toMatchObject({ paused: false });
      const retry = await inbound(restartedPort, nextCall);
      expect(retry.status).toBe(503);
      expect(await retry.text()).toBe('');
      expect(await admission.mock.results.at(-1)?.value).toMatchObject({ status: 'REJECTED', reason: 'AI_BUSY' });
      expect((await sessions(mediaTenant))[0]).toMatchObject({
        ai_state: 'END_UNCONFIRMED', usage_state: 'PENDING', charged_minutes: null,
      });
      expect(await gate(mediaTenant)).toMatchObject({ state: 'BUSY' });
      expect((await client.query('SELECT used_minutes::text FROM pilot_usage WHERE tenant_id=$1', [mediaTenant])).rows[0])
        .toEqual({ used_minutes: '5' });

      const listeningSipOnly = once(sipOnlyServer, 'listening');
      sipOnlyServer.listen(0, '127.0.0.1');
      await listeningSipOnly;
      const sipOnlyPort = (sipOnlyServer.address() as AddressInfo).port;
      admission.mockClear();
      expect((await inbound(sipOnlyPort, nextCall)).status).toBe(503);
      expect(admission).not.toHaveBeenCalled();
    } finally {
      media.close();
      socket?.terminate();
      restarted?.transport.close();
      const servers = [mixedServer, restarted?.server, sipOnlyServer];
      await Promise.all(servers.map((server) => server?.listening
        ? new Promise<void>((done) => server.close(() => done())) : undefined));
    }
  });
});

it.each([
  {
    providerOutcome: 'accepted',
    toolResult: { status: 'RELAY_ACCEPTED_BY_PROVIDER', reason: 'WORKSHOP_RELAY_MODE', visit_confirmed: false },
    operationStatus: 'COMPLETED',
  },
  { providerOutcome: 'timeout', toolResult: { status: 'PENDING_VERIFICATION' }, operationStatus: 'UNCERTAIN' },
  { providerOutcome: 'rejected', toolResult: { status: 'RELAY_FAILED' }, operationStatus: 'FAILED' },
])('uses signed Twilio routes, handles SMS $providerOutcome and settles voice after restart', async ({
  providerOutcome, toolResult, operationStatus,
}) => {
  await withAdmissionFixture(async ({ makeTenant, admit, client, pool, fixture, sessions, gate, keys }) => {
    const tenantId = await makeTenant({ pilot: 'NOT_ACTIVATED' });
    const sms = config.twilioSms!;
    await client.query('UPDATE tenant_config SET voice_profile_ref=$1, sms_profile_ref=$2, employee_phone=$3 WHERE tenant_id=$4',
      [twilioVoiceProfile, twilioSmsProfile, sms.TWILIO_SMS_TEST_RECIPIENT, tenantId]);
    await registerAuditKey(client, keys.writerId('audit'));
    const budget = new AuditBudgetStore(fixture.createPool());
    const reserve = () => budget.reserve(keys.writerId('audit'), 3);
    const codec = new AesGcmAuditCodec(keys);
    let remoteFields: Record<string, unknown> = { status: 'in-progress' };
    const providerFetch = vi.fn<typeof fetch>(async (url, init) => {
      const sid = String(url).match(/\/(CA[a-f0-9]{32})\.json$/)?.[1];
      expect(String(url)).toBe(`https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${voice.TWILIO_ACCOUNT_SID}/Calls/${sid}.json`);
      if (init?.method === 'POST') {
        expect(sid).toBe(parent);
        expect((init.body as URLSearchParams).get('Twiml')).toContain('<Hangup/>');
        throw new Error('test ambiguous outcome');
      }
      if (sid === child) return Response.json({ sid, account_sid: voice.TWILIO_ACCOUNT_SID, parent_call_sid: parent,
        direction: 'outbound-dial', ...remoteFields });
      expect([parent, competingParent, inactivePilotParent]).toContain(sid);
      return Response.json({ sid, account_sid: voice.TWILIO_ACCOUNT_SID, parent_call_sid: null, direction: 'inbound',
        status: 'in-progress', date_created: new Date().toISOString(),
        from: sid === competingParent ? voice.TWILIO_SECOND_TEST_CALLER_NUMBER : voice.TWILIO_TEST_CALLER_NUMBER,
        to: voice.TWILIO_VOICE_NUMBER });
    });
    const api = new TwilioVoiceApi(voice.TWILIO_ACCOUNT_SID, voice.TWILIO_AUTH_TOKEN, providerFetch);
    const lifecycle = new PgCallLifecycleRepository(pool, codec, twilioVoiceProfile);
    const repository = new PgTwilioVoiceRepository(pool, keys);
    const smsFetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${voice.TWILIO_ACCOUNT_SID}/Messages.json`);
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
      expect(Object.fromEntries(init!.body as URLSearchParams)).toMatchObject({
        To: sms.TWILIO_SMS_TEST_RECIPIENT, MessagingServiceSid: sms.TWILIO_MESSAGING_SERVICE_SID,
        SmartEncoded: 'false', ContentRetention: 'discard', AddressRetention: 'obfuscate',
      });
      expect((init!.body as URLSearchParams).get('Body')).toContain('Łucja Próbna');
      if (providerOutcome === 'rejected') {
        return Response.json({ code: 21610, message: 'raw provider detail' }, { status: 400 });
      }
      return Response.json({ sid: `SM${'7'.repeat(32)}`, account_sid: voice.TWILIO_ACCOUNT_SID,
        messaging_service_sid: sms.TWILIO_MESSAGING_SERVICE_SID, status: 'accepted' }, { status: 201 });
    });
    const timeoutFetch = vi.fn(stagingSmsTimeoutFetch);
    const operations = new PgCallOperationRepository(pool, keys, codec);
    const makeDispatch = (fetchSms: typeof fetch) => new DispatchRelay(new ClaimOperation(operations),
      new AuthorizeOperation(operations), new FinalizeOperation(operations), new TwilioSmsPort(voice.TWILIO_ACCOUNT_SID, sms, fetchSms));
    let ready = false;
    const server = createApp({ config, isReady: () => ready, reportInternalError: vi.fn(),
      twilioVoice: { config: voice, api, repository, admit, apply: new ApplyAiFacts(lifecycle), reserve },
      tools: { pool, resolver: new PgCallContextResolver(pool, twilioToolTransportVerifier(voice.ELEVENLABS_TOOLS_TOKEN, repository)),
        stagingRelayReplay: providerOutcome !== 'rejected',
        ...(providerOutcome === 'timeout' ? { stagingRelayTimeout: makeDispatch(timeoutFetch) } : {}),
        dispatchRelay: makeDispatch(smsFetch), relayToken: new HmacRelayToken(keys), permitProvider: () => budget.reserve(keys.writerId('audit'), 1),
        isReady: () => ready, reportInternalError: vi.fn() } }).listen(0, '127.0.0.1');
    let answeredAt: string;
    try {
      await once(server, 'listening');
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const post = (path: string, fields: Record<string, string>, sign = true) => {
        const hmac = createHmac('sha1', voice.TWILIO_AUTH_TOKEN).update(voice.TWILIO_PUBLIC_ORIGIN + path);
        for (const name of Object.keys(fields).sort()) hmac.update(name).update(fields[name]!);
        return fetch(origin + path, { method: 'POST', body: new URLSearchParams(fields),
          ...(sign ? { headers: { 'x-twilio-signature': hmac.digest('base64') } } : {}) });
      };
      const inbound = { AccountSid: voice.TWILIO_ACCOUNT_SID, CallSid: parent, Direction: 'inbound',
        From: voice.TWILIO_TEST_CALLER_NUMBER, To: voice.TWILIO_VOICE_NUMBER };
      expect((await post(twilioInboundPath, inbound, false)).status).toBe(403);
      expect((await post(twilioInboundPath, inbound)).status).toBe(503);
      expect(providerFetch).not.toHaveBeenCalled();
      ready = true;
      const unknownCaller = await post(twilioInboundPath, { ...inbound, From: '+15005550004' });
      expect(unknownCaller.status).toBe(200);
      expect(await unknownCaller.text()).toContain('<Hangup/>');
      expect(providerFetch).not.toHaveBeenCalled();

      const inactiveCall = await post(twilioInboundPath, { ...inbound, CallSid: inactivePilotParent });
      expect(inactiveCall.status).toBe(200);
      expect(await inactiveCall.text()).toBe(
        '<Response><Say language="pl-PL" voice="Polly.Ewa">Asystent jest teraz niedostępny. Prosimy spróbować później.</Say><Hangup/></Response>');
      expect(await gate(tenantId)).toMatchObject({ state: 'IDLE' });
      expect(await sessions(tenantId)).toMatchObject([{ ai_state: 'REJECTED', charged_minutes: null }]);
      await client.query(`UPDATE pilot_usage SET activated_at=clock_timestamp(), ends_at=clock_timestamp()+interval '14 days'
        WHERE tenant_id=$1`, [tenantId]);

      const xml = await (await post(twilioInboundPath, inbound)).text();
      expect(xml).toContain('timeLimit="180" record="do-not-record"');
      expect(xml).toContain('password="a&amp;&quot;&lt;"');
      expect(xml).not.toContain(voice.TWILIO_TEST_CALLER_NUMBER);
      const correlation = xml.match(/\?x-gloso-probe-correlation=([a-f0-9.-]+)<\/Sip>/)?.[1];
      expect(correlation).toBeDefined();
      const competingCall = await post(twilioInboundPath, { ...inbound, CallSid: competingParent, From: voice.TWILIO_SECOND_TEST_CALLER_NUMBER! });
      expect(competingCall.status).toBe(200);
      expect(await competingCall.text()).toBe(
        '<Response><Say language="pl-PL" voice="Polly.Ewa">Asystent prowadzi teraz inną rozmowę. Prosimy zadzwonić ponownie za chwilę.</Say><Hangup/></Response>');
      expect(await (await post(twilioInboundPath, inbound)).text()).not.toContain('<Sip');
      expect((await sessions(tenantId)).filter((row) => row.ai_state !== 'REJECTED')).toHaveLength(1);
      expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });

      const finish = (binding: string, body: unknown = { action: 'finish' }) => fetch(origin + toolsFinishPath, {
        method: 'POST', headers: { authorization: `Bearer ${voice.ELEVENLABS_TOOLS_TOKEN}`,
          'x-gloso-probe-correlation': binding, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const request = { client_name: 'Łucja Próbna', contact_phone: '+12025550190',
        vehicle: { make: 'Fiat', model: 'Panda' }, problem_description: 'Próba świateł',
        preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST' };
      const tool = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(origin + path, {
        method: 'POST', headers: { authorization: `Bearer ${voice.ELEVENLABS_TOOLS_TOKEN}`,
          'x-gloso-probe-correlation': correlation!, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
      });
      expect((await finish(correlation!)).status).toBe(409);
      expect((await tool('/tools/relay', request)).status).toBe(401);
      const replayPath = '/tools/staging/relay-replay';
      expect((await tool(replayPath, request)).status).toBe(providerOutcome === 'rejected' ? 404 : 401);
      const timeoutPath = '/tools/staging/relay-timeout';
      expect((await tool(timeoutPath, request)).status).toBe(providerOutcome === 'timeout' ? 401 : 404);
      answeredAt = new Date().toUTCString();
      const progress = { AccountSid: voice.TWILIO_ACCOUNT_SID, ParentCallSid: parent, CallSid: child,
        Timestamp: answeredAt, CallStatus: 'in-progress', SequenceNumber: '1', CallbackSource: 'call-progress-events' };
      expect((await post(twilioProgressPath, progress, false)).status).toBe(403);
      expect((await post(twilioProgressPath, { ...progress, ParentCallSid: competingParent })).status).toBe(403);
      expect((await post(twilioProgressPath, progress)).status).toBe(204);
      expect((await post(twilioProgressPath, { ...progress, CallSid: `CA${'8'.repeat(32)}` })).status).toBe(403);
      expect((await sessionRow()).ai_state).toBe('ACTIVE');
      expect((await tool('/tools/bookings', {})).status).toBe(404);
      expect((await tool('/tools/relay', request, { 'x-test-call-id': 'test-only' })).status).toBe(401);
      expect((await tool('/tools/relay', request, { 'x-gloso-probe-correlation': `${correlation!.slice(0, -64)}${'0'.repeat(64)}` })).status).toBe(401);
      expect(await (await tool('/tools/relay', { ...request, contact_phone: null })).json()).toEqual({
        code: 'INCOMPLETE_REQUEST', missing_fields: ['contact_phone'],
      });
      expect(smsFetch).not.toHaveBeenCalled();
      expect((await client.query('SELECT 1 FROM public.operations WHERE tenant_id=$1', [tenantId])).rowCount).toBe(0);
      const relayPath = { accepted: replayPath, timeout: timeoutPath, rejected: '/tools/relay' }[providerOutcome]!;
      const relayResponse = await tool(relayPath, request);
      expect(relayResponse.status).toBe(200);
      expect(await relayResponse.json()).toEqual(providerOutcome === 'accepted'
        ? { ...toolResult, replay_check: 'OPERATION_REPLAY' } : toolResult);
      expect(await (await tool('/tools/relay', { ...request, problem_description: 'Inna usterka' })).json())
        .toMatchObject({ status: 'OPERATION_REPLAY', operation_status: operationStatus, operation_kind: 'RELAY_SMS' });
      expect(smsFetch).toHaveBeenCalledTimes(providerOutcome === 'timeout' ? 0 : 1);
      expect(timeoutFetch).toHaveBeenCalledTimes(providerOutcome === 'timeout' ? 1 : 0);
      expect((await client.query('SELECT status, dispatch_attempt FROM public.operations WHERE tenant_id=$1', [tenantId])).rows)
        .toEqual([{ status: operationStatus, dispatch_attempt: 1 }]);
      expect((await finish(correlation!, { action: 'finish', callId: competingParent })).status).toBe(400);
      expect((await finish(`${correlation!.slice(0, -64)}${'0'.repeat(64)}`)).status).toBe(403);
      const attempts = await Promise.all([finish(correlation!), finish(correlation!)]);
      expect(await Promise.all(attempts.map((response) => response.json()))).toEqual(expect.arrayContaining([
        { status: 'ALREADY_REQUESTED' }, { status: 'OUTCOME_UNKNOWN' },
      ]));
      expect(providerFetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
      expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });
    } finally { await new Promise<void>((done) => server.close(() => done())); }

    // The provider exposes only the final child state, as if its terminal callback were lost.
    remoteFields = { status: 'completed', start_time: answeredAt!, end_time: answeredAt!, duration: '0' };
    const restartedPool = fixture.createPool();
    const saved = new PgTwilioVoiceRepository(restartedPool, keys);
    const correlationRow = await sessionRow();
    expect(correlationRow.voice_finish_requested).toBe(true);
    expect(await saved.issueCorrelation(correlationRow.call_id, correlationRow.start_owner_token)).toBeNull();
    const restarted = new PgCallLifecycleRepository(restartedPool, codec, twilioVoiceProfile);
    const reconcile = new ReconcileCallLifecycle(restarted, api, new ApplyAiFacts(restarted), reserve);
    await reconcile.runOnce(); // First scan reconciles bound calls without waiting for the admission deadline.
    await reconcile.runOnce();
    expect(await sessionRow()).toMatchObject({ ai_state: 'ENDED', usage_state: 'SETTLED', charged_minutes: 0 });
    expect(await gate(tenantId)).toMatchObject({ state: 'IDLE' });

    async function sessionRow() { return (await sessions(tenantId)).find((row) => row.provider_call_ref === parent); }
  });
});
