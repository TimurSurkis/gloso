import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Router } from 'express';
import { expect, it, vi } from 'vitest';
import { readConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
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
