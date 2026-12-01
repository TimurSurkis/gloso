import type { CalendarCreateResult, CalendarInspectResult, CalendarPort,
  CalendarReadBusyResult } from '../modules/bookings/domain/calendar-port.js';

/**
 * Fail-closed Calendar composition used when no local mock provider URL is
 * configured. It never invents availability, success or a missing event:
 * busy/read inspection is UNAVAILABLE and create is UNKNOWN. Recovery check then
 * stores CHECKED/UNAVAILABLE with no eligible outcome and cannot resolve a gate.
 */
export class UnconfiguredCalendarPort implements CalendarPort {
  async readBusy(): Promise<CalendarReadBusyResult> { return { status: 'UNAVAILABLE' }; }
  async createEvent(): Promise<CalendarCreateResult> { return { status: 'UNKNOWN' }; }
  async inspectEvent(): Promise<CalendarInspectResult> { return { status: 'UNAVAILABLE' }; }
}
