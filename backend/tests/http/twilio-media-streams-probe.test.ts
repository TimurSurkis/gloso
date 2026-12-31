import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createMediaStreamsProbe } from '../../scripts/twilio-media-streams-probe-app.js';
import { twilioMediaPath, twilioMediaStatusPath } from '../../src/http/twilio-media-streams.js';
import { twilioInboundPath } from '../../src/http/twilio-voice-routes.js';
import { mediaPeer, streamSid } from '../helpers/signed-media-stream.js';

it.each(['accept', 'reject', 'unreachable', 'delayed'] as const)('admits only one fresh, signed test call (mode: %s)', async (mode) => {
  const origin = 'https://voice.example.test';
  const accountSid = `AC${'1'.repeat(32)}`;
  const caller = '+12025550190';
  const called = '+12025550101';
  const token = randomBytes(16).toString('hex');
  const staleSid = `CA${'1'.repeat(32)}`;
  const approvedSid = `CA${'2'.repeat(32)}`;
  const freshInbound = vi.fn(async (sid: string) => new Date(Date.now() - (sid === staleSid ? 360_000 : 1000)));
  const recognize = vi.fn(async () => 'Tak.');
  const synthesize = vi.fn(async () => Buffer.from([1]));
  const probe = createMediaStreamsProbe({
    config: { TWILIO_PUBLIC_ORIGIN: origin, TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: token },
    calledNumber: called, testCaller: caller, api: { freshInbound }, speech: { recognize, synthesize },
    goodbye: Buffer.from([2]),
    ...(mode === 'reject' || mode === 'unreachable' ? { statusCallbacks: mode } : {}),
    ...(mode === 'delayed' ? { readinessDelayMs: 200 } : {}),
  });
  let socket: WebSocket | undefined;
  try {
    const listening = once(probe.server, 'listening');
    probe.server.listen(0, '127.0.0.1');
    await listening;
    const base = `http://127.0.0.1:${(probe.server.address() as AddressInfo).port}`;
    async function post(path: string, fields: Record<string, string>, signed = true) {
      const body = new URLSearchParams(fields);
      body.sort();
      const canonical = [...body].map(([key, value]) => key + value).join('');
      const signature = createHmac('sha1', token).update(origin + path + canonical).digest('base64');
      const response = await fetch(base + path, {
        method: 'POST', body, headers: signed ? { 'x-twilio-signature': signature } : {},
      });
      return { status: response.status, xml: await response.text() };
    }
    const inbound = (sid: string, from = caller, to = called, signed = true) => post(twilioInboundPath, {
      AccountSid: accountSid, CallSid: sid, Direction: 'inbound', From: from, To: to,
    }, signed);

    expect((await fetch(base + '/health/ready')).status).toBe(204);
    expect(probe.status()).toEqual({ state: 'WAITING_FOR_CALL' });
    expect((await inbound(approvedSid, caller, called, false)).status).toBe(403);
    expect((await inbound(approvedSid, '+12025550191')).xml).toBe('<Response><Hangup/></Response>');
    expect((await inbound(approvedSid, caller, '+12025550102')).xml).toBe('<Response><Hangup/></Response>');
    expect(freshInbound).not.toHaveBeenCalled();

    expect((await inbound(staleSid)).xml).toBe('<Response><Hangup/></Response>');
    expect(probe.status()).toEqual({ state: 'WAITING_FOR_CALL' });
    const accepted = await inbound(approvedSid);
    expect(accepted.xml).toContain('<Connect><Stream');
    const callbackOrigin = mode === 'unreachable' ? 'https://gloso-media-status.invalid' : origin;
    expect(accepted.xml).toContain(`statusCallback="${callbackOrigin}${twilioMediaStatusPath}"`);
    expect(accepted.xml).toContain('url="wss://voice.example.test/twilio/voice/media"');
    expect(await inbound(approvedSid)).toEqual(accepted);
    expect((await inbound(`CA${'3'.repeat(32)}`)).xml).toBe('<Response><Hangup/></Response>');
    expect(freshInbound).toHaveBeenCalledTimes(2);
    expect(freshInbound).toHaveBeenLastCalledWith(approvedSid, caller, called);
    expect(probe.status()).toMatchObject({ state: 'UNBOUND', localReady: false, twilioStarted: false });
    expect(JSON.stringify(probe.status())).not.toContain(approvedSid);
    expect(recognize).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();

    const grant = /name="streamGrant" value="([a-f0-9]{64})"/.exec(accepted.xml)?.[1];
    const streamName = /name="(gloso-[a-f0-9]{32})"/.exec(accepted.xml)?.[1];
    expect(grant).toBeDefined();
    expect(streamName).toBeDefined();
    socket = new WebSocket(base.replace('http:', 'ws:') + twilioMediaPath, { headers: {
      'x-twilio-signature': createHmac('sha1', token).update(`wss://voice.example.test${twilioMediaPath}`).digest('base64'),
    } });
    const peer = mediaPeer(socket);
    await once(socket, 'open');
    const callback = (event: string, signed = true) => post(twilioMediaStatusPath, {
      AccountSid: accountSid, CallSid: approvedSid, StreamSid: streamSid, StreamName: streamName!,
      StreamEvent: event, Timestamp: new Date().toISOString(),
    }, signed);
    if (mode === 'delayed') expect((await callback('stream-started')).status).toBe(204);
    peer.start(grant!, streamSid, accountSid, approvedSid);
    await vi.waitFor(() => expect(probe.status()).toMatchObject({ localReady: true }));
    expect((await callback('stream-started', false)).status).toBe(403);
    if (mode === 'accept' || mode === 'reject') expect((await callback('stream-started')).status).toBe(mode === 'reject' ? 503 : 204);
    const closed = once(socket, 'close');
    peer.stop();
    await closed;
    if (mode !== 'unreachable') expect((await callback('stream-stopped')).status).toBe(mode === 'reject' ? 503 : 204);
    const callbacksAccepted = mode === 'accept' || mode === 'delayed';
    expect(probe.status()).toMatchObject({ state: callbacksAccepted ? 'COMPARABLE' : 'INCOMPLETE',
      localDetached: true, twilioStarted: callbacksAccepted, twilioStopped: callbacksAccepted,
      twilioStartReceivedBeforeReady: mode === 'delayed' });
    if (mode === 'delayed') expect(probe.status().providerStartToLocalReadyMs).toBeGreaterThanOrEqual(200);
  } finally {
    socket?.terminate();
    await probe.close();
  }
});
