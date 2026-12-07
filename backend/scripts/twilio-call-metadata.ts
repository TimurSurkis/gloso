import type { VoiceProbeConfig } from './twilio-voice-probe-app.js';

export function createTwilioCallMetadata(config: VoiceProbeConfig, fetchImpl: typeof fetch = fetch) {
  const authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`;
  const callsUrl = `https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls`;

  return async (sid: string, parentSid: string | null) => {
    if (!/^CA[0-9a-f]{32}$/i.test(sid)) return undefined;
    const response = await fetchImpl(`${callsUrl}/${sid}.json`, {
      headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) { await response.body?.cancel(); return undefined; }
    const call = await response.json() as { sid?: unknown; account_sid?: unknown; parent_call_sid?: unknown;
      status?: unknown; start_time?: unknown; end_time?: unknown; duration?: unknown };
    if (call.sid !== sid || call.account_sid !== config.accountSid || call.parent_call_sid !== parentSid
      || typeof call.status !== 'string') return undefined;
    const start = typeof call.start_time === 'string' ? Date.parse(call.start_time) : NaN;
    const end = typeof call.end_time === 'string' ? Date.parse(call.end_time) : NaN;
    const seconds = typeof call.duration === 'string' && /^\d{1,6}$/.test(call.duration) ? Number(call.duration) : undefined;
    return { status: call.status, start, end, seconds };
  };
}
