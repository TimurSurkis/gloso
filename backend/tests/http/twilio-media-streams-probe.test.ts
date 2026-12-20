import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createMediaStreamsProbe } from '../../scripts/twilio-media-streams-probe-app.js';
import { twilioInboundPath } from '../../src/http/twilio-voice-routes.js';

it('admits only one fresh, signed call from the configured test number', async () => {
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
  });
  try {
    const listening = once(probe.server, 'listening');
    probe.server.listen(0, '127.0.0.1');
    await listening;
    const base = `http://127.0.0.1:${(probe.server.address() as AddressInfo).port}`;
    async function inbound(sid: string, from = caller, to = called, signed = true) {
      const body = new URLSearchParams({ AccountSid: accountSid, CallSid: sid, Direction: 'inbound', From: from, To: to });
      body.sort();
      const canonical = [...body].map(([key, value]) => key + value).join('');
      const signature = createHmac('sha1', token).update(origin + twilioInboundPath + canonical).digest('base64');
      const response = await fetch(base + twilioInboundPath, {
        method: 'POST', body, headers: signed ? { 'x-twilio-signature': signature } : {},
      });
      return { status: response.status, xml: await response.text() };
    }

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
    expect(await inbound(approvedSid)).toEqual(accepted);
    expect((await inbound(`CA${'3'.repeat(32)}`)).xml).toBe('<Response><Hangup/></Response>');
    expect(freshInbound).toHaveBeenCalledTimes(2);
    expect(freshInbound).toHaveBeenLastCalledWith(approvedSid, caller, called);
    expect(probe.status()).toMatchObject({ state: 'UNBOUND', localReady: false, twilioStarted: false });
    expect(JSON.stringify(probe.status())).not.toContain(approvedSid);
    expect(recognize).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();
  } finally { await probe.close(); }
});
