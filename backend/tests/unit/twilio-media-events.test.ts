import { expect, it, vi } from 'vitest';
import { TwilioVoiceApi } from '../../src/infrastructure/twilio-voice-api.js';

const accountSid = `AC${'1'.repeat(32)}`;
const binding = {
  callSid: `CA${'2'.repeat(32)}`,
  streamSid: `MZ${'3'.repeat(32)}`,
  streamName: `gloso-${'4'.repeat(32)}`,
  statusCallbackUrl: 'https://voice.example.test/twilio/voice/media-status',
  admittedAt: new Date('2025-11-04T10:00:00Z'),
};
const startedAt = '2025-11-04T10:00:01.100Z';
const stoppedAt = '2025-11-04T10:00:02.200Z';

function event(kind: string, timestamp: string, parameters: Record<string, string> = {}) {
  return { request: { url: binding.statusCallbackUrl, method: 'POST', parameters: {
    account_sid: accountSid, call_sid: binding.callSid, stream_sid: binding.streamSid,
    stream_name: binding.streamName, stream_event: kind, timestamp, ...parameters,
  } }, response: { response_code: 503 } };
}
const start = event('stream-started', startedAt);
const stop = event('stream-stopped', stoppedAt);
const page = (events: unknown[], next_page_uri: string | null = null) => Response.json({ events, next_page_uri });

it('returns only the confirmed end from rejected callbacks, including retries in reverse order', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => page([stop, start, stop]));
  const api = new TwilioVoiceApi(accountSid, 'synthetic-token', fetch);
  expect(await api.findMediaStreamEnd(binding)).toEqual({ endedAt: new Date(stoppedAt) });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${accountSid}/Calls/${binding.callSid}/Events.json?PageSize=20`,
    expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }),
  );
});

it.each([
  ['missing start', [stop]],
  ['missing stop', [start]],
  ['different account', [start, event('stream-stopped', stoppedAt, { account_sid: `AC${'0'.repeat(32)}` })]],
  ['different call', [start, event('stream-stopped', stoppedAt, { call_sid: `CA${'0'.repeat(32)}` })]],
  ['different stream', [start, event('stream-stopped', stoppedAt, { stream_sid: `MZ${'0'.repeat(32)}` })]],
  ['different stream name', [start, event('stream-stopped', stoppedAt, { stream_name: `gloso-${'0'.repeat(32)}` })]],
  ['different callback URL', [start, { request: { ...stop.request, url: 'https://other.example.test/twilio/voice/media-status' } }]],
  ['stop precedes start', [start, event('stream-stopped', '2025-11-04T10:00:00.500Z')]],
  ['start precedes admission', [event('stream-started', '2025-11-04T09:59:59Z'), stop]],
  ['invalid timestamp', [start, event('stream-stopped', 'invalid')]],
  ['conflicting retries', [start, stop, event('stream-stopped', '2025-11-04T10:00:03Z')]],
  ['provider error', [start, stop, event('stream-error', stoppedAt)]],
] as const)('leaves the end unconfirmed for %s', async (_label, events) => {
  const api = new TwilioVoiceApi(accountSid, 'synthetic-token', async () => page([...events]));
  expect(await api.findMediaStreamEnd(binding)).toBeNull();
});

it.each([
  ['partial page', () => page([start, stop], '/next')],
  ['unavailable journal', () => new Response(null, { status: 503 })],
  ['oversized journal', () => Response.json({ events: [start, stop], next_page_uri: null, extra: '0'.repeat(256 * 1024) })],
] as const)('leaves the end unconfirmed for %s', async (_label, response) => {
  const api = new TwilioVoiceApi(accountSid, 'synthetic-token', async () => response());
  expect(await api.findMediaStreamEnd(binding)).toBeNull();
});
