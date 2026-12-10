import { sign } from 'node:crypto';
import { request } from 'node:https';
import { z } from 'zod';
import type {
  CalendarCreateRequest, CalendarCreateResult, CalendarInspectResult, CalendarMarker, CalendarPort,
  CalendarReadBusyResult, CalendarTarget,
} from '../modules/bookings/domain/calendar-port.js';

const tokenUrl = new URL('https://oauth2.googleapis.com/token');
const calendarUrl = 'https://www.googleapis.com/calendar/v3';
export const googleStagingProfile = 'google-staging';
const fields = 'id,status,extendedProperties/private';
const scopes = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
].join(' ');

const tokenResponse = z.object({ access_token: z.string().min(1), token_type: z.literal('Bearer') });
const eventResponse = z.object({
  id: z.string(),
  status: z.literal('confirmed'),
  extendedProperties: z.object({ private: z.object({
    gloso_protocol: z.string(),
    gloso_operation: z.string(),
  }) }),
});
const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value))
  .refine((value) => Number.isFinite(value.getTime()));
const busyResponse = z.object({ calendars: z.record(z.string(), z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  busy: z.array(z.object({ start: instant, end: instant }).refine(({ start, end }) => start < end)),
})) });

interface GoogleServiceAccount {
  readonly client_email: string;
  readonly private_key: string;
  readonly allowedCalendarRef?: string;
}

function serviceAccountAssertion(account: GoogleServiceAccount): string {
  const issuedAt = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    iss: account.client_email, scope: scopes, aud: tokenUrl.href, iat: issuedAt, exp: issuedAt + 300,
  })).toString('base64url');
  const unsigned = `${header}.${claims}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), account.private_key).toString('base64url')}`;
}

function eventMatches(body: unknown, eventId: string, marker: CalendarMarker): boolean {
  const parsed = eventResponse.safeParse(body);
  if (!parsed.success) return false;
  const properties = parsed.data.extendedProperties.private;
  return parsed.data.id === eventId && properties.gloso_protocol === marker.glosoProtocol
    && properties.gloso_operation === marker.glosoOperation;
}

interface GoogleResponse {
  readonly status: number;
  readonly body: unknown;
}

// One native HTTPS request: no redirect, SDK retry, or refresh-and-replay.
function requestJson(url: URL, method: 'GET' | 'POST', headers: Record<string, string>,
  body: string | undefined, timeoutMs: number): Promise<GoogleResponse> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method, headers: body === undefined ? headers : { ...headers, 'content-length': String(Buffer.byteLength(body)) },
      signal: AbortSignal.timeout(timeoutMs),
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.destroy();
        resolve({ status, body: null });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('error', reject);
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 512 * 1024) {
          response.destroy(new Error('GOOGLE_RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
        } catch {
          reject(new Error('GOOGLE_RESPONSE_INVALID'));
        }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export class GoogleCalendarPort implements CalendarPort {
  constructor(private readonly profiles: ReadonlyMap<string, GoogleServiceAccount>,
    private readonly send: typeof requestJson = requestJson) {}

  async readBusy(target: CalendarTarget, rangeStart: Date, rangeEnd: Date): Promise<CalendarReadBusyResult> {
    try {
      const result = await this.calendarRequest(target, '/freeBusy', 'POST', 5_000, {
        timeMin: rangeStart.toISOString(), timeMax: rangeEnd.toISOString(), items: [{ id: target.calendarRef }],
      });
      if (result?.status !== 200) return { status: 'UNAVAILABLE' };
      const parsed = busyResponse.safeParse(result.body);
      const busy = parsed.success && Object.hasOwn(parsed.data.calendars, target.calendarRef)
        ? parsed.data.calendars[target.calendarRef]?.busy : undefined;
      if (busy === undefined) return { status: 'UNAVAILABLE' };
      return { status: 'AVAILABLE', busy: busy.map(({ start, end }) => ({ startAt: start, endAt: end })) };
    } catch {
      return { status: 'UNAVAILABLE' };
    }
  }

  async createEvent(input: CalendarCreateRequest): Promise<CalendarCreateResult> {
    try {
      const { content, eventId, marker, target } = input;
      const description = [content.customerName, content.contactPhone,
        content.vehicle && `${content.vehicle.make} ${content.vehicle.model}`, content.details]
        .filter((line) => line !== null).join('\n');
      const result = await this.calendarRequest(target,
        `/calendars/${encodeURIComponent(target.calendarRef)}/events?fields=${encodeURIComponent(fields)}&sendUpdates=none`,
        'POST', 10_000, {
          id: eventId, summary: content.title, description,
          start: { dateTime: input.startAt.toISOString() },
          end: { dateTime: input.endAt.toISOString() },
          extendedProperties: { private: { gloso_protocol: marker.glosoProtocol, gloso_operation: marker.glosoOperation } },
        });
      // Provider refusals are not yet on the V-04 terminal allowlist.
      return result !== null && result.status >= 200 && result.status < 300 && eventMatches(result.body, eventId, marker)
        ? { status: 'CREATED' } : { status: 'UNKNOWN' };
    } catch {
      return { status: 'UNKNOWN' };
    }
  }

  async inspectEvent(target: CalendarTarget, eventId: string, marker: CalendarMarker): Promise<CalendarInspectResult> {
    try {
      const result = await this.calendarRequest(target,
        `/calendars/${encodeURIComponent(target.calendarRef)}/events/${encodeURIComponent(eventId)}?fields=${encodeURIComponent(fields)}`,
        'GET', 5_000);
      if (result?.status === 404) return { status: 'NOT_FOUND' };
      if (result?.status === 410) return { status: 'MISMATCH' };
      if (result === null || result.status < 200 || result.status >= 300) return { status: 'UNAVAILABLE' };
      return eventMatches(result.body, eventId, marker) ? { status: 'MATCHED' } : { status: 'MISMATCH' };
    } catch {
      return { status: 'UNAVAILABLE' };
    }
  }

  private async calendarRequest(target: CalendarTarget, path: string, method: 'POST' | 'GET',
    timeoutMs: number, body?: unknown): Promise<GoogleResponse | null> {
    const profile = this.profiles.get(target.profileRef);
    if (profile === undefined || (profile.allowedCalendarRef !== undefined && profile.allowedCalendarRef !== target.calendarRef)) return null;
    const deadline = performance.now() + timeoutMs;
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: serviceAccountAssertion(profile),
    });
    const token = await this.send(tokenUrl, 'POST', { 'content-type': 'application/x-www-form-urlencoded' },
      form.toString(), 5_000);
    const parsed = tokenResponse.safeParse(token.body);
    if (token.status !== 200 || !parsed.success) return null;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return null;
    return this.send(new URL(`${calendarUrl}${path}`), method,
      { authorization: `Bearer ${parsed.data.access_token}`, 'content-type': 'application/json' },
      body === undefined ? undefined : JSON.stringify(body), remaining);
  }
}
