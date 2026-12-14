import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { attachLocalTwilioMediaStreams, twilioMediaPath } from '../../src/http/twilio-media-streams.js';
import { twilioInboundPath } from '../../src/http/twilio-voice-routes.js';
import type { ContactDialogueDependencies } from '../../src/infrastructure/twilio-contact-dialogue.js';

const origin = 'https://voice.example.test';
const accountSid = `AC${'1'.repeat(32)}`;
const callSid = `CA${'2'.repeat(32)}`;
const streamSid = `MZ${'3'.repeat(32)}`;
const otherStream = `MZ${'4'.repeat(32)}`;

function mediaPeer(socket: WebSocket) {
  let sequence = 0;
  const marks: string[] = [];
  const clips: number[] = [];
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.event === 'mark') marks.push(message.mark.name);
    if (message.event === 'media') {
      const clip = Buffer.from(message.media.payload, 'base64');
      clips.push(clip[0]!);
      clip.fill(0);
    }
  });
  const send = (event: string, fields: object, sid = streamSid) =>
    socket.send(JSON.stringify({ event, streamSid: sid, sequenceNumber: String(++sequence), ...fields }));
  return {
    marks, clips,
    start(streamGrant: string) {
      socket.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
      send('start', { start: {
        accountSid, callSid, streamSid, tracks: ['inbound'], customParameters: { streamGrant },
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
      } });
    },
    acknowledge(name: string, sid = streamSid) {
      send('mark', { mark: { name } }, sid);
    },
    sayYes() {
      for (const payload of [Buffer.alloc(480, 1), Buffer.alloc(1600, 0xff), Buffer.alloc(1600, 0xff)]) {
        send('media', { media: { track: 'inbound', payload: payload.toString('base64') } });
      }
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

async function withCall(deps: Partial<ContactDialogueDependencies>, check: (fixture: {
  socket: WebSocket; peer: ReturnType<typeof mediaPeer>; xml: string;
}) => Promise<void>) {
  const app = express();
  const server = createServer(app);
  const secret = randomBytes(32).toString('hex');
  const sign = (message: string) => createHmac('sha1', secret).update(message).digest('base64');
  const media = attachLocalTwilioMediaStreams(server, {
    config: { TWILIO_PUBLIC_ORIGIN: origin, TWILIO_AUTH_TOKEN: secret, TWILIO_ACCOUNT_SID: accountSid },
    async admit() {
      return { call: { tenantId: 'tenant', callId: 'call', binding: callSid },
        allowedCountries: null, expiresAt: Date.now() + 10_000 };
    },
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
    const fields = new URLSearchParams({
      AccountSid: accountSid, CallSid: callSid, Direction: 'inbound',
      From: '+12025550190', To: '+12025550101',
    });
    fields.sort();
    const canonical = [...fields].map(([key, value]) => key + value).join('');
    const response = await fetch(`http://${host}${twilioInboundPath}`, { method: 'POST', body: fields,
      headers: { 'x-twilio-signature': sign(origin + twilioInboundPath + canonical) } });
    expect(response.status).toBe(200);
    const xml = await response.text();
    const grant = /name="streamGrant" value="([a-f0-9]{64})"/.exec(xml)?.[1];
    expect(grant).toBeDefined();

    socket = new WebSocket(`ws://${host}${twilioMediaPath}`, { headers: {
      'x-twilio-signature': sign(`wss://voice.example.test${twilioMediaPath}`),
    } });
    const peer = mediaPeer(socket);
    await once(socket, 'open');
    peer.start(grant!);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
    peer.acknowledge(peer.marks[0]!);
    await check({ socket, peer, xml });
  } finally {
    media.close();
    socket?.terminate();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

it('clears audio and discards late recognition when the caller stops the signed Media Stream', async () => {
  let complete!: (text: string) => void;
  const recognition = new Promise<string>((resolve) => { complete = resolve; });
  const recognize = vi.fn((_audio: Buffer, _signal: AbortSignal) => recognition);
  const onContactReady = vi.fn();

  await withCall({ recognize, onContactReady }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    const [audio, signal] = recognize.mock.calls[0]!;
    expect(audio[0]).toBe(1);
    peer.stop(otherStream);
    await peer.roundTrip();
    expect(signal.aborted).toBe(false);

    const closed = once(socket, 'close');
    peer.stop();
    expect((await closed)[0]).toBe(1000);
    expect(signal.aborted).toBe(true);
    expect(audio.every((byte) => byte === 0)).toBe(true);
    complete('Tak.');
    await recognition;
    expect(onContactReady).not.toHaveBeenCalled();
    expect(peer.clips).toEqual([1]);
  });
});

it('closes the Media Stream at the goodbye mark without waiting for the caller to stop', async () => {
  const goodbye = Buffer.from([2, 3]);
  const onContactReady = vi.fn(async () => ({ goodbye }));
  await withCall({ onContactReady }, async ({ socket, peer, xml }) => {
    expect(xml).toContain('</Stream></Connect><Hangup/></Response>');
    peer.sayYes();
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2));
    const introMark = peer.marks[0]!;
    const goodbyeMark = peer.marks[1]!;
    expect(goodbyeMark).not.toBe(introMark);
    expect(peer.clips).toEqual([1, 2]);
    expect(goodbye.equals(Buffer.alloc(2))).toBe(true);

    peer.acknowledge(introMark);
    peer.acknowledge(goodbyeMark, otherStream);
    await peer.roundTrip();
    expect(socket.readyState).toBe(WebSocket.OPEN);

    const closed = once(socket, 'close');
    peer.acknowledge(goodbyeMark);
    expect((await closed)[0]).toBe(1000);
    expect(onContactReady).toHaveBeenCalledOnce();
  });
});

it('cancels local goodbye synthesis on disconnect and wipes the result if it arrives late', async () => {
  let complete!: (value: { goodbye: Buffer }) => void;
  const synthesis = new Promise<{ goodbye: Buffer }>((resolve) => { complete = resolve; });
  const onContactReady = vi.fn<ContactDialogueDependencies['onContactReady']>((_call, _submit, _signal) => synthesis);
  await withCall({ onContactReady }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
    const [, , signal] = onContactReady.mock.calls[0]!;
    const closed = once(socket, 'close');
    socket.close(1000);
    await closed;
    await vi.waitFor(() => expect(signal.aborted).toBe(true));

    const goodbye = Buffer.from([2, 3]);
    complete({ goodbye });
    await vi.waitFor(() => expect(goodbye.equals(Buffer.alloc(2))).toBe(true));
    expect(peer.clips).toEqual([1]);
  });
});
