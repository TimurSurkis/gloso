import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { Router } from 'express';
import { expect, it, vi } from 'vitest';
import { readConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createMediaStreamsAdmission } from '../../src/http/twilio-media-admission.js';
import { attachLocalTwilioMediaStreams } from '../../src/http/twilio-media-streams.js';
import type { TwilioVoiceDependencies } from '../../src/http/twilio-voice-routes.js';
import { toolsFinishPath, twilioInboundPath, twilioProgressPath } from '../../src/http/twilio-voice-routes.js';

it('fails closed on every legacy SIP route in Media Streams runtime', async () => {
  const config = readConfig({ NODE_ENV: 'test', PROVIDER_MODE: 'twilio', VOICE_RUNTIME: 'media-streams',
    ADMIN_API_TOKEN: '1'.repeat(64), TWILIO_PUBLIC_ORIGIN: 'https://voice.example',
    TWILIO_ACCOUNT_SID: `AC${'2'.repeat(32)}`, TWILIO_AUTH_TOKEN: '3'.repeat(32),
    TWILIO_VOICE_NUMBER: '+15005550001', TWILIO_TEST_CALLER_NUMBER: '+15005550002' });
  const voice = { config: config.twilioVoice } as TwilioVoiceDependencies;
  const server = createApp({ config, isReady: () => true, reportInternalError: vi.fn(), twilioVoice: voice })
    .listen(0, '127.0.0.1');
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

it('mounts the media router only for the explicit Twilio Media Streams runtime', async () => {
  const admin = '1'.repeat(64);
  const account = `AC${'2'.repeat(32)}`;
  const common = { NODE_ENV: 'test' as const, PROVIDER_MODE: 'twilio' as const,
    ADMIN_API_TOKEN: admin, TWILIO_PUBLIC_ORIGIN: 'https://voice.example',
    TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: '3'.repeat(32),
    TWILIO_VOICE_NUMBER: '+15005550001', TWILIO_TEST_CALLER_NUMBER: '+15005550002' };
  const mediaConfig = readConfig({ ...common, VOICE_RUNTIME: 'media-streams' });
  const mediaRouter = Router();
  mediaRouter.get('/__test/media-mounted', (_request, response) => response.status(204).end());
  const mediaServer = createApp({ config: mediaConfig, isReady: () => true, reportInternalError: vi.fn(),
    twilioVoice: { config: mediaConfig.twilioVoice } as TwilioVoiceDependencies, twilioMediaStreams: mediaRouter })
    .listen(0, '127.0.0.1');
  try {
    await once(mediaServer, 'listening');
    const origin = `http://127.0.0.1:${(mediaServer.address() as AddressInfo).port}`;
    expect((await fetch(origin + '/__test/media-mounted')).status).toBe(204);
  } finally { await new Promise<void>((done) => mediaServer.close(() => done())); }

  const sipConfig = readConfig({ ...common, VOICE_RUNTIME: 'sip', ELEVENLABS_SIP_USERNAME: 'voice',
    ELEVENLABS_SIP_PASSWORD: 'secret', ELEVENLABS_TOOLS_TOKEN: '4'.repeat(64) });
  const sipServer = createApp({ config: sipConfig, isReady: () => true, reportInternalError: vi.fn(),
    twilioVoice: { config: sipConfig.twilioVoice } as TwilioVoiceDependencies, twilioMediaStreams: mediaRouter })
    .listen(0, '127.0.0.1');
  try {
    await once(sipServer, 'listening');
    const origin = `http://127.0.0.1:${(sipServer.address() as AddressInfo).port}`;
    expect((await fetch(origin + '/__test/media-mounted')).status).toBe(404);
  } finally { await new Promise<void>((done) => sipServer.close(() => done())); }
});

it('admits only signed, provider-verified calls on the configured Media Streams test route', async () => {
  const to = '+15005550001';
  const primary = '+15005550002';
  const secondary = '+15005550003';
  const config = readConfig({ NODE_ENV: 'test', PROVIDER_MODE: 'twilio', VOICE_RUNTIME: 'media-streams',
    ADMIN_API_TOKEN: '1'.repeat(64), TWILIO_PUBLIC_ORIGIN: 'https://voice.example',
    TWILIO_ACCOUNT_SID: `AC${'2'.repeat(32)}`, TWILIO_AUTH_TOKEN: '3'.repeat(32),
    TWILIO_VOICE_NUMBER: to, TWILIO_TEST_CALLER_NUMBER: primary, TWILIO_SECOND_TEST_CALLER_NUMBER: secondary,
  }).twilioVoice!;
  const occurredAt = new Date();
  const freshInbound = vi.fn<TwilioVoiceDependencies['api']['freshInbound']>().mockResolvedValue(occurredAt);
  const tenantForNumber = vi.fn<TwilioVoiceDependencies['repository']['tenantForNumber']>().mockResolvedValue('test-workshop');
  const execute = vi.fn<TwilioVoiceDependencies['admit']['execute']>(async () => ({
    status: 'ADMITTED', callId: 'test-call', startOwnerToken: 'test-owner',
    expiresAt: new Date(Date.now() + 180_000), aiDeadlineAt: new Date(Date.now() + 180_000), maxAiSeconds: 180,
  }));
  const ready = vi.fn(() => true);
  const app = express();
  const server = createServer(app);
  const media = attachLocalTwilioMediaStreams(server, {
    config, admit: createMediaStreamsAdmission({ config, api: { freshInbound },
      repository: { tenantForNumber }, admit: { execute } }, ready),
    recognize: vi.fn(), synthesize: vi.fn(), onContactReady: vi.fn(),
  });
  app.use(media.router);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let sequence = 0;
    async function inbound(from: string, destination = to, signed = true,
      callSid = `CA${(++sequence).toString(16).padStart(32, '0')}`) {
      const body = new URLSearchParams({ AccountSid: config.TWILIO_ACCOUNT_SID, CallSid: callSid,
        Direction: 'inbound', From: from, To: destination });
      body.sort();
      const signature = createHmac('sha1', config.TWILIO_AUTH_TOKEN)
        .update(config.TWILIO_PUBLIC_ORIGIN + twilioInboundPath + [...body].map(([key, value]) => key + value).join(''))
        .digest('base64');
      const response = await fetch(base + twilioInboundPath, { method: 'POST', body,
        headers: signed ? { 'x-twilio-signature': signature } : {} });
      return { status: response.status, xml: await response.text(), callSid };
    }

    expect((await inbound(primary, to, false)).status).toBe(403);
    for (const [from, destination] of [
      ['+15005550009', to], ['anonymous', to], ['restricted', to], ['', to], [primary, '+15005550009'],
    ] as const) {
      expect(await inbound(from, destination)).toMatchObject({ status: 200, xml: '<Response><Hangup/></Response>' });
    }
    ready.mockReturnValueOnce(false);
    expect((await inbound(primary)).xml).toBe('<Response><Hangup/></Response>');
    expect(freshInbound).not.toHaveBeenCalled();
    expect(tenantForNumber).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    freshInbound.mockResolvedValueOnce(null);
    expect((await inbound(primary)).xml).toBe('<Response><Hangup/></Response>');
    expect(tenantForNumber).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();

    for (const from of [primary, secondary]) {
      const response = await inbound(from);
      expect(response.xml).toContain('<Connect><Stream');
      expect(freshInbound).toHaveBeenLastCalledWith(response.callSid, from, to);
      expect(tenantForNumber).toHaveBeenLastCalledWith(to);
      expect(execute).toHaveBeenLastCalledWith({
        tenantId: 'test-workshop', providerProfileRef: 'twilio-ie1', providerIncomingIdentity: response.callSid,
      }, { binding: { profileRef: 'twilio-ie1', callRef: response.callSid, aiRef: null }, occurredAt,
        expectedVoiceNumber: to, voiceRuntime: 'media-streams' });
    }
    expect(execute).toHaveBeenCalledTimes(2);

    const alreadyAdmitted = await inbound(primary);
    expect(alreadyAdmitted.xml).toContain('<Connect><Stream');
    execute.mockResolvedValueOnce({ status: 'REJECTED', reason: 'ADMIN_PAUSED', callId: 'paused-call' });
    const paused = await inbound(primary);
    expect(paused).toMatchObject({ status: 503, xml: '' });
    expect(await inbound(primary, to, true, alreadyAdmitted.callSid)).toEqual(alreadyAdmitted);
    execute.mockResolvedValueOnce({ status: 'ADMISSION_REPLAY', aiState: 'REJECTED',
      callId: 'paused-call', expiresAt: new Date(Date.now() + 180_000) });
    expect(await inbound(primary, to, true, paused.callSid)).toEqual(paused);

    execute.mockResolvedValueOnce({ status: 'DEPENDENCY_UNAVAILABLE' });
    expect(await inbound(primary)).toMatchObject({ status: 503, xml: '' });
    expect((await inbound(primary)).xml).toContain('<Connect><Stream');
  } finally {
    media.close();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
