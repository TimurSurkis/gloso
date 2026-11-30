import { DateTime } from 'luxon';
import { HolidayCoverageUnavailable } from '../domain/holiday-calendar.js';
import type { HolidayCalendar } from '../domain/holiday-calendar.js';
import { SCHEDULING_TIMEZONE } from '../domain/schedule.js';

export { SCHEDULING_TIMEZONE };

export interface HolidayCoverageInput {
  /** Instant whose Europe/Warsaw local date is `today`; fresh check time. */
  readonly now: Date;
  /** Local calendar days after `today`, horizon inclusive. */
  readonly horizonDays: number;
  readonly closeOnPublicHolidays: boolean;
  /** Explicit per-date exceptions fully define a date; no holiday lookup. */
  readonly exceptionDates: readonly string[];
  readonly calendar: HolidayCalendar;
}

/**
 * Tenant-level coverage for a CALENDAR route: every required local date from
 * today to end of horizon must have KNOWN holiday data. Dates with an explicit
 * exception and tenants with `close_on_public_holidays=false` are not checked.
 * Unknown required year/corrupt adapter -> HolidayCoverageUnavailable; never a
 * fake open day. Caller must not call this for a surely-Relay route.
 */
export function checkHolidayCoverage(input: HolidayCoverageInput): void {
  try {
    if (!input.closeOnPublicHolidays) return;
    if (!Number.isInteger(input.horizonDays) || input.horizonDays < 1) throw new HolidayCoverageUnavailable();
    const start = DateTime.fromJSDate(input.now, { zone: SCHEDULING_TIMEZONE });
    if (!start.isValid) throw new HolidayCoverageUnavailable();
    const exceptions = new Set(input.exceptionDates);
    const firstDay = start.startOf('day');
    for (let offset = 0; offset <= input.horizonDays; offset += 1) {
      const day = firstDay.plus({ days: offset });
      const iso = day.toISODate();
      if (iso === null) throw new HolidayCoverageUnavailable();
      if (exceptions.has(iso)) continue; // explicit exception defines date; no holiday lookup
      const lookup = input.calendar.holiday(iso);
      if (lookup.status !== 'KNOWN') throw new HolidayCoverageUnavailable();
    }
  } catch (error: unknown) {
    if (error instanceof HolidayCoverageUnavailable) throw error;
    throw new HolidayCoverageUnavailable();
  }
}
