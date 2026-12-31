import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { expect, vi } from 'vitest';
import WebSocket from 'ws';
import { attachLocalTwilioMediaStreams, twilioMediaEndedPath, twilioMediaPath, twilioMediaStatusPath } from '../../src/http/twilio-media-streams.js';
import type { MediaStreamsDependencies } from '../../src/http/twilio-media-streams.js';
import { twilioInboundPath } from '../../src/http/twilio-voice-routes.js';
import type { ContactDialogueDependencies } from '../../src/infrastructure/twilio-contact-dialogue.js';
import { TwilioVoiceApi } from '../../src/infrastructure/twilio-voice-api.js';

export const origin = 'https://voice.example.test';
export const accountSid = `AC${'1'.repeat(32)}`;
export const callSid = `CA${'2'.repeat(32)}`;
export const streamSid = `MZ${'3'.repeat(32)}`;
export const otherStream = `MZ${'4'.repeat(32)}`;

export function mediaPeer(socket: WebSocket) {
  let sequence = 0;
  const marks: string[] = [];
  const clips: number[] = [];
  let lastClipAt = 0;
  let clears = 0;
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.event === 'mark') marks.push(message.mark.name);
    if (message.event === 'clear') clears++;
    if (message.event === 'media') {
      lastClipAt = performance.now();
      const clip = Buffer.from(message.media.payload, 'base64');
      clips.push(clip[0]!);
      clip.fill(0);
    }
  });
  const send = (event: string, fields: object, sid = streamSid) =>
    socket.send(JSON.stringify({ event, streamSid: sid, sequenceNumber: String(++sequence), ...fields }));
  const media = (frame: Buffer) => send('media', { media: { track: 'inbound', payload: frame.toString('base64') } });
  function speak(audio: Buffer, trailingQuietSamples = 4800) {
    const frames = Buffer.alloc(Math.ceil(audio.length / 160) * 160 + trailingQuietSamples, 0xff);
    audio.copy(frames);
    try {
      for (let offset = 0; offset < frames.length; offset += 160) {
        media(frames.subarray(offset, offset + 160));
      }
    } finally { frames.fill(0); }
  }
  return {
    marks, clips, media, get clears() { return clears; }, get lastClipAt() { return lastClipAt; },
    start(streamGrant: string, sid = streamSid, account = accountSid, call = callSid, includeConnected = true) {
      if (includeConnected) socket.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
      send('start', { start: {
        accountSid: account, callSid: call, streamSid: sid, tracks: ['inbound'], customParameters: { streamGrant },
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
      } }, sid);
    },
    acknowledge(name: string, sid = streamSid) {
      send('mark', { mark: { name } }, sid);
    },
    speak,
    sayYes() {
      speak(Buffer.alloc(480, 1));
    },
    enterDigits(value: string) {
      for (const digit of value) send('dtmf', { dtmf: { track: 'inbound_track', digit } });
    },
    stop(sid = streamSid) {
      send('stop', { stop: { accountSid, callSid } }, sid);
    },
    async roundTrip() {
      const pong = once(socket, 'pong');
      socket.ping();
      await pong;
    },
  };
}

export async function withCall(deps: Partial<ContactDialogueDependencies>
  & Pick<MediaStreamsDependencies, 'onReady' | 'onStreamStopped' | 'onUnconfirmedEnd'>, check: (fixture: {
  socket: WebSocket; peer: ReturnType<typeof mediaPeer>; xml: string; grant: string;
  admit: ReturnType<typeof vi.fn>;
  timing: () => ReturnType<ReturnType<typeof attachLocalTwilioMediaStreams>['streamTiming']>;
  callback: (event: string, timestamp: string, fields?: Record<string, string>, signed?: boolean) => Promise<number>;
  afterStream: (fields?: Record<string, string>, signed?: boolean) => Promise<Response>;
  repeatInbound: (from: string) => Promise<Response>;
}) => Promise<void>, startImmediately = true, lifetimeMs = 10_000, from = '+12025550190',
  call = { tenantId: 'tenant', callId: 'call' }) {
  const app = express();
  const server = createServer(app);
  const secret = randomBytes(32).toString('hex');
  const sign = (message: string) => createHmac('sha1', secret).update(message).digest('base64');
  const to = '+12025550101';
  const api = new TwilioVoiceApi(accountSid, secret, async () => Response.json({
    sid: callSid, account_sid: accountSid, parent_call_sid: null, status: 'in-progress',
    direction: 'inbound', from, to, date_created: new Date().toISOString(),
  }));
  const admit = vi.fn<MediaStreamsDependencies['admit']>(async (incoming) => {
    if (await api.freshInbound(incoming.callSid, incoming.from, incoming.to) === null) return null;
    return { call: { ...call, binding: callSid },
      allowedCountries: null, expiresAt: Date.now() + lifetimeMs };
  });
  const media = attachLocalTwilioMediaStreams(server, {
    config: { TWILIO_PUBLIC_ORIGIN: origin, TWILIO_AUTH_TOKEN: secret, TWILIO_ACCOUNT_SID: accountSid },
    admit,
    recognize: async () => 'Tak.',
    synthesize: async () => Buffer.from([1]),
    onContactReady: async () => {},
    ...deps,
  });
  app.use(media.router);
  let socket: WebSocket | undefined;
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    async function post(path: string, fields: Record<string, string>, signed: boolean) {
      const body = new URLSearchParams(fields);
      body.sort();
      const canonical = [...body].map(([key, value]) => key + value).join('');
      return fetch(`http://${host}${path}`, { method: 'POST', body,
        headers: signed ? { 'x-twilio-signature': sign(origin + path + canonical) } : {} });
    }
    const repeatInbound = (caller: string) => post(twilioInboundPath, {
      AccountSid: accountSid, CallSid: callSid, Direction: 'inbound',
      From: caller, To: to,
    }, true);
    const response = await repeatInbound(from);
    expect(response.status).toBe(200);
    const xml = await response.text();
    const grant = /name="streamGrant" value="([a-f0-9]{64})"/.exec(xml)?.[1];
    expect(grant).toBeDefined();
    const name = /name="(gloso-[a-f0-9]{32})"/.exec(xml)?.[1];
    expect(name).toBeDefined();

    socket = new WebSocket(`ws://${host}${twilioMediaPath}`, { headers: {
      'x-twilio-signature': sign(`wss://voice.example.test${twilioMediaPath}`),
    } });
    const peer = mediaPeer(socket);
    await once(socket, 'open');
    if (startImmediately) {
      peer.start(grant!);
      await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
      peer.acknowledge(peer.marks[0]!);
    }
    await check({ socket, peer, xml, grant: grant!, admit, repeatInbound, timing: () => media.streamTiming(callSid),
      afterStream: (fields, signed = true) => post(twilioMediaEndedPath, {
        AccountSid: accountSid, CallSid: callSid, ...fields,
      }, signed),
      async callback(event, timestamp, fields, signed = true) {
        return (await post(twilioMediaStatusPath, {
          AccountSid: accountSid, CallSid: callSid, StreamSid: streamSid, StreamName: name!,
          StreamEvent: event, Timestamp: timestamp, ...fields,
        }, signed)).status;
      },
    });
  } finally {
    media.close();
    socket?.terminate();
    await new Promise<void>((done) => server.close(() => done()));
  }
}
