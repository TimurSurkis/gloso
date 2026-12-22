import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { makePiper, transcribe } from '../../scripts/local-voice-engines.js';
import { attachLocalTwilioMediaStreams, twilioMediaPath, twilioMediaStatusPath } from '../../src/http/twilio-media-streams.js';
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
  function speak(audio: Buffer) {
    const frames = Buffer.alloc(Math.ceil(audio.length / 160) * 160 + 3200, 0xff);
    audio.copy(frames);
    try {
      for (let offset = 0; offset < frames.length; offset += 160) {
        send('media', { media: { track: 'inbound', payload: frames.subarray(offset, offset + 160).toString('base64') } });
      }
    } finally { frames.fill(0); }
  }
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
    speak,
    sayYes() {
      speak(Buffer.alloc(480, 1));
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
  socket: WebSocket; peer: ReturnType<typeof mediaPeer>; xml: string; grant: string;
  timing: () => ReturnType<ReturnType<typeof attachLocalTwilioMediaStreams>['streamTiming']>;
  callback: (event: string, timestamp: string, fields?: Record<string, string>, signed?: boolean) => Promise<number>;
}) => Promise<void>, startImmediately = true, lifetimeMs = 10_000) {
  const app = express();
  const server = createServer(app);
  const secret = randomBytes(32).toString('hex');
  const sign = (message: string) => createHmac('sha1', secret).update(message).digest('base64');
  const media = attachLocalTwilioMediaStreams(server, {
    config: { TWILIO_PUBLIC_ORIGIN: origin, TWILIO_AUTH_TOKEN: secret, TWILIO_ACCOUNT_SID: accountSid },
    async admit() {
      return { call: { tenantId: 'tenant', callId: 'call', binding: callSid },
        allowedCountries: null, expiresAt: Date.now() + lifetimeMs };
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
    async function post(path: string, fields: Record<string, string>, signed: boolean) {
      const body = new URLSearchParams(fields);
      body.sort();
      const canonical = [...body].map(([key, value]) => key + value).join('');
      return fetch(`http://${host}${path}`, { method: 'POST', body,
        headers: signed ? { 'x-twilio-signature': sign(origin + path + canonical) } : {} });
    }
    const response = await post(twilioInboundPath, {
      AccountSid: accountSid, CallSid: callSid, Direction: 'inbound',
      From: '+12025550190', To: '+12025550101',
    }, true);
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
    await check({ socket, peer, xml, grant: grant!, timing: () => media.streamTiming(callSid),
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

const localTurns = ['Tak.', 'Nazywam się Jan Kowalski.', 'Adres odbioru to ulica Kwiatowa.', 'Świeci się kontrolka oleju.'];

async function checkPostContactMasking(withSpeech: boolean) {
  const speak = withSpeech ? await makePiper(process.env.VOICE_PIPER_BIN ?? '', process.env.VOICE_PIPER_FIXTURE_MODEL ?? '') : null;
  const timing = { timeout: withSpeech ? 35_000 : 1000 };
  const request = vi.fn(async () => 'Synthetic reply');
  const onContactReady = vi.fn(async () => {});
  const onTurnResult = vi.fn();
  const recognize = vi.fn((audio: Buffer, signal: AbortSignal) => withSpeech
    ? transcribe(Number(process.env.VOICE_WHISPER_SMALL_PORT ?? '8179'), audio, undefined, signal)
    : Promise.resolve(localTurns[audio[0]! - 1] ?? ''));
  const deps: Partial<ContactDialogueDependencies> = { recognize, onContactReady,
    localModel: { request, knownValues: () => ({ name: ['Jan Kowalski'] }), onTurnResult } };
  await withCall(deps, async ({ peer }) => {
    async function say(index: number) {
      const audio = speak ? await speak(localTurns[index]!) : Buffer.alloc(480, index + 1);
      try { peer.speak(audio); }
      finally { audio.fill(0); }
    }

    await say(1);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2), timing);
    peer.acknowledge(peer.marks[1]!);
    expect(request).not.toHaveBeenCalled();
    expect(onContactReady).not.toHaveBeenCalled();

    await say(0);
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce(), timing);
    await say(1);
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(1), timing);
    const masked = { role: 'user', content: '[IMIE]' };
    expect(request).toHaveBeenCalledExactlyOnceWith([masked], expect.any(AbortSignal));

    await say(2);
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(2), timing);
    expect(onTurnResult.mock.calls[1]?.[1]).toBe('REPEAT_DESCRIPTION');
    expect(request).toHaveBeenCalledTimes(1);

    if (!withSpeech) {
      peer.speak(Buffer.alloc(10 * 8000 + 480, 4));
      await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(3));
      expect(onTurnResult.mock.calls[2]?.[1]).toBe('REPEAT_DESCRIPTION');
      expect(recognize).toHaveBeenCalledTimes(4);
    }

    await say(3);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2), timing);
    expect(request).toHaveBeenNthCalledWith(2, [masked, { role: 'user', content: 'Świeci się kontrolka oleju.' }],
      expect.any(AbortSignal));
  }, true, withSpeech ? 120_000 : 10_000);
}

it('opens a masked local dialogue only after contact selection', () => checkPostContactMasking(false));
it.runIf(process.env.GLOSO_TEST_LOCAL_CONTACT_SPEECH === '1')(
  'masks Whisper transcription from a signed local Media Stream', { timeout: 120_000 },
  () => checkPostContactMasking(true),
);

it('aborts the masked model request and ignores its late reply when the Media Stream closes', async () => {
  let reply!: (text: string) => void;
  const pending = new Promise<string>((resolve) => { reply = resolve; });
  const request = vi.fn((_messages: unknown, _signal: AbortSignal) => pending);
  const onContactReady = vi.fn(async () => {});
  const onTurnResult = vi.fn();
  await withCall({ onContactReady,
    recognize: async (audio) => audio[0] === 1 ? 'Tak.' : 'Piszczą hamulce.',
    localModel: { request, knownValues: () => ({}), onTurnResult },
  }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
    peer.speak(Buffer.alloc(480, 2));
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const [, signal] = request.mock.calls[0]!;
    const closed = once(socket, 'close');
    peer.stop();
    await closed;
    expect(signal.aborted).toBe(true);
    reply('Late model response');
    await pending;
    expect(onTurnResult).not.toHaveBeenCalled();
  });
});

it('closes the Media Stream at the goodbye mark without waiting for the caller to stop', async () => {
  const goodbye = Buffer.from([2, 3]);
  const onContactReady = vi.fn(async () => ({ goodbye }));
  await withCall({ onContactReady }, async ({ socket, peer, xml, timing }) => {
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
    expect(timing()?.localDetachedAt).toBeNull();

    const closed = once(socket, 'close');
    peer.acknowledge(goodbyeMark);
    expect((await closed)[0]).toBe(1000);
    expect(timing()).toMatchObject({ state: 'INCOMPLETE', detachReason: 'LOCAL_HANGUP', twilioStoppedAt: null });
    expect(onContactReady).toHaveBeenCalledOnce();
  });
});

it('binds signed callbacks to WebSocket readiness before greeting and separates the two clocks', async () => {
  let release!: (clip: Buffer) => void;
  const greeting = new Promise<Buffer>((resolve) => { release = resolve; });
  const synthesize = vi.fn(() => greeting);
  try {
    await withCall({ synthesize }, async ({ socket, peer, xml, grant, timing, callback }) => {
      expect(xml).toContain(`statusCallback="${origin}${twilioMediaStatusPath}" statusCallbackMethod="POST"`);
      const start = new Date(Date.now() - 1500);
      expect(await callback('stream-started', start.toISOString(), {}, false)).toBe(403);
      expect(await callback('stream-started', start.toISOString(), { AccountSid: `AC${'9'.repeat(32)}` })).toBe(403);
      expect(await callback('stream-started', start.toISOString(), { StreamName: 'another-stream' })).toBe(403);
      expect(await callback('stream-started', 'invalid')).toBe(400);
      expect(await callback('stream-started', start.toISOString(), { StreamSid: otherStream })).toBe(204);
      expect(await callback('stream-started', start.toISOString())).toBe(204);
      expect(timing()).toMatchObject({ state: 'UNBOUND', localReadyAt: null, twilioStartedAt: null });

      peer.start(grant);
      await peer.roundTrip();
      expect(synthesize).toHaveBeenCalledOnce();
      expect(peer.clips).toEqual([]);
      expect(timing()).toMatchObject({
        state: 'INCOMPLETE', localDetachedAt: null, twilioStartedAt: start.getTime(), twilioStoppedAt: null,
      });
      expect(timing()!.localReadyAt).toBeGreaterThan(start.getTime());
      const stopped = once(socket, 'close');
      peer.stop();
      expect((await stopped)[0]).toBe(1000);
      expect(timing()).toMatchObject({ state: 'INCOMPLETE', detachReason: 'CALLER_STOP', twilioStoppedAt: null });
      expect(timing()!.localDetachedAt).toBeGreaterThanOrEqual(timing()!.localReadyAt!);

      const stop = new Date(timing()!.localDetachedAt! + 200);
      expect(await callback('stream-stopped', stop.toISOString(), { StreamSid: otherStream })).toBe(409);
      expect(await callback('stream-stopped', stop.toISOString())).toBe(204);
      expect(await callback('stream-stopped', stop.toISOString())).toBe(204);
      expect(timing()).toMatchObject({
        state: 'COMPARABLE', twilioStartedAt: start.getTime(), twilioStoppedAt: stop.getTime(),
      });
      expect(timing()!.localDetachedAt).toBeLessThan(stop.getTime());
    }, false);
  } finally { release(Buffer.from([3])); }
});

it('keeps callbacks unbound when a TwiML grant was issued but the voice dialogue never started', async () => {
  await withCall({}, async ({ socket, peer, grant, timing, callback }) => {
    const stop = new Date();
    const start = new Date(stop.getTime() - 1000);
    expect(await callback('stream-stopped', stop.toISOString())).toBe(204);
    expect(await callback('stream-started', start.toISOString())).toBe(204);
    const closed = once(socket, 'close');
    peer.start(grant.replace(/^./, (character) => character === '0' ? '1' : '0'));
    expect((await closed)[0]).toBe(1008);
    expect(timing()).toMatchObject({
      state: 'UNBOUND', localReadyAt: null, localDetachedAt: null, twilioStartedAt: null, twilioStoppedAt: null,
    });
  }, false);
});

it('keeps a missing start unresolved and rejects conflicting timing without overwriting the first value', async () => {
  await withCall({}, async ({ socket, timing, callback }) => {
    const stop = new Date();
    const start = new Date(stop.getTime() - 2000);
    const closed = once(socket, 'close');
    socket.close(1000);
    await closed;
    await vi.waitFor(() => expect(timing()?.detachReason).toBe('SOCKET_LOST'));
    expect(await callback('stream-error', start.toISOString(), { StreamError: 'raw provider detail' })).toBe(204);
    expect(timing()).toMatchObject({ state: 'INCOMPLETE', twilioReportedError: true, twilioStoppedAt: null });
    expect(await callback('stream-stopped', stop.toISOString())).toBe(204);
    expect(timing()).toMatchObject({ state: 'INCOMPLETE', twilioStartedAt: null, twilioStoppedAt: stop.getTime() });
    expect(await callback('stream-started', start.toISOString())).toBe(204);
    expect(timing()?.state).toBe('COMPARABLE');
    expect(await callback('stream-started', new Date(start.getTime() - 1000).toISOString())).toBe(409);
    expect(timing()).toMatchObject({ state: 'CONFLICT', twilioStartedAt: start.getTime() });
    expect(JSON.stringify(timing())).not.toContain('raw provider detail');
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
