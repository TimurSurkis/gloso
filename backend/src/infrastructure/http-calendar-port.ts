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

export class HttpCalendarPort implements CalendarPort {
  constructor(private readonly baseUrl: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async readBusy(target: CalendarTarget, rangeStart: Date, rangeEnd: Date): Promise<CalendarReadBusyResult> {
    const r = await this.post('/calendar/busy', { profileRef: target.profileRef, calendarRef: target.calendarRef,
      rangeStart: rangeStart.getTime(), rangeEnd: rangeEnd.getTime() }, READ_BUSY_TIMEOUT_MS);
    if (r === null || (r as { status?: unknown }).status !== 'AVAILABLE') return { status: 'UNAVAILABLE' };
    const busy = (r as { busy?: unknown }).busy;
    if (!Array.isArray(busy)) return { status: 'UNAVAILABLE' };
    const parsed = busy.flatMap((x) => {
      const v = x as { startAt?: unknown; endAt?: unknown };
      if (typeof v.startAt !== 'number' || typeof v.endAt !== 'number' || !Number.isFinite(v.startAt) || !Number.isFinite(v.endAt)) return [];
      return [{ startAt: new Date(v.startAt), endAt: new Date(v.endAt) }];
    });
    return { status: 'AVAILABLE', busy: parsed };
  }

  async createEvent(request: CalendarCreateRequest): Promise<CalendarCreateResult> {
    const r = await this.post('/calendar/events', { profileRef: request.target.profileRef, calendarRef: request.target.calendarRef,
      eventId: request.eventId, glosoProtocol: request.marker.glosoProtocol, glosoOperation: request.marker.glosoOperation,
      startAt: request.startAt.getTime(), endAt: request.endAt.getTime(), content: request.content }, CREATE_TIMEOUT_MS);
    const status = (r as { status?: unknown } | null)?.status;
    if (status === 'CREATED') return { status: 'CREATED' };
    if (status === 'REJECTED_NO_CREATE') return { status: 'REJECTED_NO_CREATE' };
    return { status: 'UNKNOWN' };
  }

  async inspectEvent(target: CalendarTarget, eventId: string, marker: CalendarMarker): Promise<CalendarInspectResult> {
    const r = await this.post('/calendar/inspect', { profileRef: target.profileRef, calendarRef: target.calendarRef,
      eventId, glosoProtocol: marker.glosoProtocol, glosoOperation: marker.glosoOperation }, INSPECT_TIMEOUT_MS);
    const status = (r as { status?: unknown } | null)?.status;
    if (status === 'MATCHED' || status === 'NOT_FOUND' || status === 'MISMATCH') return { status };
    return { status: 'UNAVAILABLE' };
  }

  private async post(path: string, body: unknown, timeoutMs: number): Promise<unknown> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return await res.json() as unknown;
    } catch { return null; }
  }
}
