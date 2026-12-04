import { z } from 'zod';
import type { CalendarCreateRequest, CalendarCreateResult, CalendarInspectResult, CalendarMarker, CalendarPort,
  CalendarReadBusyResult, CalendarTarget } from '../modules/bookings/domain/calendar-port.js';

/**
 * HTTP adapter to a provider that honors the CalendarPort contract (local mock
 * or a future verified Google adapter). Conservative unknown: any timeout,
 * abort, redirect, unexplained/incomplete answer, parse error or provider
 * error maps to UNKNOWN / UNAVAILABLE, never silent success. No SDK/HTTP/proxy
 * retry; redirects are not followed; no PII in errors/logs. Timeouts are
 * bounded (readBusy/inspect 5s, create 10s) and no retry follows a timeout.
 */
export const READ_BUSY_TIMEOUT_MS = 5_000;
export const INSPECT_TIMEOUT_MS = 5_000;
export const CREATE_TIMEOUT_MS = 10_000;

const epochMillis = z.int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000);
const busyResponse = z.strictObject({ status: z.literal('AVAILABLE'),
  busy: z.array(z.strictObject({ startAt: epochMillis, endAt: epochMillis })
    .refine(({ startAt, endAt }) => startAt < endAt)),
});

export class HttpCalendarPort implements CalendarPort {
  constructor(private readonly baseUrl: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async readBusy(target: CalendarTarget, rangeStart: Date, rangeEnd: Date): Promise<CalendarReadBusyResult> {
    const response = await this.post('/calendar/busy', { profileRef: target.profileRef, calendarRef: target.calendarRef,
      rangeStart: rangeStart.getTime(), rangeEnd: rangeEnd.getTime() }, READ_BUSY_TIMEOUT_MS);
    const parsed = busyResponse.safeParse(response?.body);
    if (!parsed.success) return { status: 'UNAVAILABLE' };
    return { status: 'AVAILABLE', busy: parsed.data.busy.map(({ startAt, endAt }) =>
      ({ startAt: new Date(startAt), endAt: new Date(endAt) })) };
  }

  async createEvent(request: CalendarCreateRequest): Promise<CalendarCreateResult> {
    const response = await this.post('/calendar/events', { profileRef: request.target.profileRef, calendarRef: request.target.calendarRef,
      eventId: request.eventId, glosoProtocol: request.marker.glosoProtocol, glosoOperation: request.marker.glosoOperation,
      startAt: request.startAt.getTime(), endAt: request.endAt.getTime(), content: request.content }, CREATE_TIMEOUT_MS);
    const status = (response?.body as { status?: unknown } | null | undefined)?.status;
    if (status === 'CREATED') return { status: 'CREATED' };
    if (status === 'REJECTED_NO_CREATE') return { status: 'REJECTED_NO_CREATE' };
    return { status: 'UNKNOWN' };
  }

  async inspectEvent(target: CalendarTarget, eventId: string, marker: CalendarMarker): Promise<CalendarInspectResult> {
    const response = await this.post('/calendar/inspect', { profileRef: target.profileRef, calendarRef: target.calendarRef,
      eventId, glosoProtocol: marker.glosoProtocol, glosoOperation: marker.glosoOperation }, INSPECT_TIMEOUT_MS);
    if (response?.status === 404) return { status: 'NOT_FOUND' };
    const status = (response?.body as { status?: unknown } | null | undefined)?.status;
    if (status === 'MATCHED' || status === 'NOT_FOUND' || status === 'MISMATCH') return { status };
    return { status: 'UNAVAILABLE' };
  }

  private async post(path: string, body: unknown, timeoutMs: number): Promise<{ status: number; body: unknown } | null> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        await res.body?.cancel();
        return { status: res.status, body: null };
      }
      return { status: res.status, body: await res.json() as unknown };
    } catch { return null; }
  }
}
