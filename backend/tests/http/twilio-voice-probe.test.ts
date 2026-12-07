import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createTwilioVoiceProbe, voiceProbePath } from '../../scripts/twilio-voice-probe-app.js';

it('returns only telephone denial for a signed inbound call to the configured number', async () => {
  const accountSid = `AC${'1'.repeat(32)}`;
  const callSid = `CA${'2'.repeat(32)}`;
  const calledNumber = '+15005550001';
  const publicUrl = `https://probe.example${voiceProbePath}`;
  const report = vi.fn();
  const server = createTwilioVoiceProbe({ publicUrl, authToken: '0'.repeat(32), accountSid, calledNumber },
    report).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const body = new URLSearchParams({ To: calledNumber, Direction: 'inbound', From: '+15005550006',
      UnknownField: 'A + B', AccountSid: accountSid, CallSid: callSid }).toString();
    const headers = { 'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': 'bv1GX7SmY4r/NgoPmemCNPCsgaE=', 'x-forwarded-host': 'ignored.example' };
    const post = (path: string, payload: string, requestHeaders: Record<string, string> = headers) =>
      fetch(`${origin}${path}`, { method: 'POST', headers: requestHeaders, body: payload });

    expect(await post(voiceProbePath, body.replace('A+%2B+B', 'changed'))).toHaveProperty('status', 403);
    expect(await post(voiceProbePath, body, { 'content-type': headers['content-type'] })).toHaveProperty('status', 403);
    expect(await post(voiceProbePath, `${body}&To=other`)).toHaveProperty('status', 400);
    expect(await post(voiceProbePath, 'x'.repeat(17_000))).toHaveProperty('status', 413);
    expect(await post(`${voiceProbePath}?extra=1`, body)).toHaveProperty('status', 404);
    expect(await post('/admin/tenants', body)).toHaveProperty('status', 404);
    expect(report.mock.calls).toEqual([['SIGNATURE_MISMATCH'], ['SIGNATURE_MISSING_OR_INVALID']]);

    const response = await post(voiceProbePath, body);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/xml');
    const twiml = await response.text();
    expect(twiml).toContain('<Say language="pl-PL">');
    expect(twiml).toContain('<Hangup/>');
    expect(twiml).not.toMatch(/<Dial|<Connect|<Record|150055500|CA222/);
    expect(report).toHaveBeenLastCalledWith('VERIFIED_DENIAL');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
