import { z } from 'zod';
import type { CallLifecycleObservation, CallLifecyclePort } from '../modules/calls/application/reconcile-call-lifecycle.js';
import type { CallLifecycleBinding } from '../modules/calls/domain/lifecycle.js';

export const twilioVoiceProfile = 'twilio-ie1';
export const twilioCallSid = /^CA[0-9a-f]{32}$/i;
export const twilioGoodbyeText = 'Dziękujemy za połączenie.';
const notConnected = new Set(['busy', 'canceled', 'failed', 'no-answer']);
const mediaEventTime = z.iso.datetime({ offset: true });
const mediaEvent = z.object({
  request: z.object({
    method: z.literal('POST'),
    url: z.string(),
    parameters: z.object({
      account_sid: z.string(),
      call_sid: z.string(),
      stream_sid: z.string(),
      stream_name: z.string(),
      stream_event: z.enum(['stream-started', 'stream-stopped', 'stream-error']),
      timestamp: z.unknown(),
    }),
  }),
});
const callEventsPage = z.object({ events: z.array(z.unknown()).max(20), next_page_uri: z.null() });
const callEventsResponseLimit = 256 * 1024;

interface TrustedMediaStream {
  readonly callSid: string;
  readonly streamSid: string;
  readonly streamName: string;
  readonly statusCallbackUrl: string;
  readonly admittedAt: Date;
}

export interface MediaStreamLifecycleBinding extends CallLifecycleBinding {
  readonly streamName: string;
  readonly statusCallbackUrl: string;
  readonly admittedAt: Date;
}

async function readCallEventsPage(response: Response): Promise<unknown> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
      bytes += value.byteLength;
      if (bytes > callEventsResponseLimit) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}

export function xmlAttribute(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
    .replaceAll('\r', '&#13;').replaceAll('\n', '&#10;').replaceAll('\t', '&#9;');
}

export class TwilioVoiceApi implements CallLifecyclePort {
  private readonly authorization: string;
  private readonly callsUrl: string;

  constructor(private readonly accountSid: string, authToken: string, private readonly request: typeof fetch = fetch) {
    this.authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
    this.callsUrl = `https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${accountSid}/Calls`;
  }

  private async get(sid: string, parentSid: string | null) {
    if (!twilioCallSid.test(sid)) return null;
    const response = await this.request(`${this.callsUrl}/${sid}.json`, {
      headers: { authorization: this.authorization }, redirect: 'error', signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) { await response.body?.cancel(); return null; }
    const call = await response.json() as { sid?: unknown; account_sid?: unknown; parent_call_sid?: unknown;
      status?: unknown; start_time?: unknown; end_time?: unknown; duration?: unknown; date_created?: unknown;
      direction?: unknown; from?: unknown; to?: unknown };
    if (call.sid !== sid || call.account_sid !== this.accountSid || (call.parent_call_sid ?? null) !== parentSid
      || typeof call.status !== 'string') return null;
    return call;
  }

  async freshInbound(sid: string, from: string, to: string): Promise<Date | null> {
    const call = await this.get(sid, null);
    if (!call || call.direction !== 'inbound' || !['ringing', 'in-progress'].includes(String(call.status))
      || call.from !== from || call.to !== to || typeof call.date_created !== 'string') return null;
    const date = new Date(call.date_created);
    return Number.isFinite(date.getTime()) ? date : null;
  }

  async findDialedChild(parentSid: string): Promise<{ sid: string; createdAt: Date } | null> {
    if (!twilioCallSid.test(parentSid)) return null;
    try {
      const query = new URLSearchParams({ ParentCallSid: parentSid, PageSize: '2' });
      const response = await this.request(`${this.callsUrl}.json?${query}`, {
        headers: { authorization: this.authorization }, redirect: 'error', signal: AbortSignal.timeout(2_500),
      });
      if (!response.ok) { await response.body?.cancel(); return null; }
      const page = await response.json() as { calls?: unknown; next_page_uri?: unknown };
      if (page.next_page_uri !== null || !Array.isArray(page.calls) || page.calls.length !== 1) return null;
      const child: unknown = page.calls[0];
      if (child === null || typeof child !== 'object') return null;
      const { sid, account_sid, parent_call_sid, direction, date_created } = child as Record<string, unknown>;
      if (typeof sid !== 'string' || !twilioCallSid.test(sid) || sid === parentSid || account_sid !== this.accountSid
        || parent_call_sid !== parentSid || direction !== 'outbound-dial' || typeof date_created !== 'string') return null;
      const createdAt = new Date(date_created);
      return Number.isFinite(createdAt.getTime()) ? { sid, createdAt } : null;
    } catch { return null; }
  }

  async inspectMediaStream(binding: MediaStreamLifecycleBinding): Promise<CallLifecycleObservation> {
    const end = await this.findMediaStreamEnd({
      callSid: binding.callRef, streamSid: binding.aiRef, streamName: binding.streamName,
      statusCallbackUrl: binding.statusCallbackUrl, admittedAt: binding.admittedAt,
    });
    return end === null ? { state: 'UNKNOWN' } : { state: 'ENDED', presence: 'UNKNOWN', endedAt: end.endedAt };
  }

  /** Re-reads the exact bound stream's status notifications after failed delivery.
   * A stop is evidence of termination, not a measurement of AI usage. */
  async findMediaStreamEnd(binding: TrustedMediaStream): Promise<{ endedAt: Date } | null> {
    const admittedAt = binding.admittedAt.getTime();
    if (!twilioCallSid.test(binding.callSid) || !/^MZ[0-9a-f]{32}$/i.test(binding.streamSid)
      || !/^gloso-[a-f0-9]{32}$/.test(binding.streamName) || !Number.isFinite(admittedAt)) return null;
    try {
      const response = await this.request(`${this.callsUrl}/${binding.callSid}/Events.json?PageSize=20`, {
        headers: { authorization: this.authorization }, redirect: 'error', signal: AbortSignal.timeout(2_500),
      });
      const page = callEventsPage.safeParse(await readCallEventsPage(response));
      if (!page.success) return null;

      const times = new Map<'stream-started' | 'stream-stopped', number>();
      const now = Date.now();
      for (const row of page.data.events) {
        const event = mediaEvent.safeParse(row);
        if (!event.success) continue;
        const { url, parameters } = event.data.request;
        const { stream_event: kind, stream_sid: sid, stream_name: name, account_sid: account, call_sid: call } = parameters;
        if (url !== binding.statusCallbackUrl || account !== this.accountSid || call !== binding.callSid
          || sid !== binding.streamSid || name !== binding.streamName) continue;
        const parsed = mediaEventTime.safeParse(parameters.timestamp);
        if (kind === 'stream-error' || !parsed.success) return null;
        const time = Date.parse(parsed.data);
        const previous = times.get(kind);
        if (!Number.isFinite(time) || time < admittedAt || time > now || (previous !== undefined && previous !== time)) return null;
        times.set(kind, time);
      }
      const started = times.get('stream-started');
      const stopped = times.get('stream-stopped');
      return started !== undefined && stopped !== undefined && started <= stopped ? { endedAt: new Date(stopped) } : null;
    } catch { return null; }
  }

  async inspect(binding: CallLifecycleBinding): Promise<CallLifecycleObservation> {
    if (binding.profileRef !== twilioVoiceProfile || binding.aiRef === binding.callRef) return { state: 'UNKNOWN' };
    try {
      const call = await this.get(binding.aiRef, binding.callRef);
      if (!call || call.direction !== 'outbound-dial') return { state: 'UNKNOWN' };
      if (['queued', 'ringing', 'in-progress'].includes(String(call.status))) return { state: 'ACTIVE' };
      const now = Date.now();
      const end = typeof call.end_time === 'string' ? Date.parse(call.end_time) : NaN;
      const endedAt = Number.isFinite(end) && end <= now ? new Date(end) : null;
      if (notConnected.has(String(call.status))) {
        const presence = call.duration === undefined || call.duration === null || call.duration === '' || call.duration === '0'
          ? 'NOT_CONNECTED' : 'UNKNOWN';
        return { state: 'ENDED', presence, endedAt };
      }
      if (call.status !== 'completed') return { state: 'UNKNOWN' };
      const start = typeof call.start_time === 'string' ? Date.parse(call.start_time) : NaN;
      if (!Number.isFinite(start) || start > now || (endedAt !== null && end < start)) {
        return { state: 'ENDED', presence: 'UNKNOWN', endedAt: null };
      }
      const seconds = typeof call.duration === 'string' && /^\d{1,6}$/.test(call.duration) ? Number(call.duration) : null;
      const consistent = endedAt !== null && seconds !== null && Math.abs((end - start) / 1_000 - seconds) <= 1;
      return { state: 'ENDED', presence: 'CONNECTED', startedAt: new Date(start), endedAt, aiSeconds: consistent ? seconds : null };
    } catch {
      return { state: 'UNKNOWN' };
    }
  }

  async finish(parentSid: string): Promise<'ACCEPTED' | 'OUTCOME_UNKNOWN'> {
    const twiml = `<Response><Say language="pl-PL">${twilioGoodbyeText}</Say><Hangup/></Response>`;
    if (!twilioCallSid.test(parentSid)) return 'OUTCOME_UNKNOWN';
    try {
      const response = await this.request(`${this.callsUrl}/${parentSid}.json`, {
        method: 'POST', headers: { authorization: this.authorization }, body: new URLSearchParams({ Twiml: twiml }),
        redirect: 'error', signal: AbortSignal.timeout(3_000),
      });
      await response.body?.cancel();
      return response.ok ? 'ACCEPTED' : 'OUTCOME_UNKNOWN';
    } catch {
      return 'OUTCOME_UNKNOWN';
    }
  }
}
