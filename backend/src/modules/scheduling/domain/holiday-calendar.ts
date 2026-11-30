/**
 * Versioned local holiday source. No network, no provider payload, no storage
 * of proposed visit dates. Local Gregorian date `YYYY-MM-DD` in
 * Europe/Warsaw; holiday policy order is date exception -> holiday policy ->
 * weekly schedule in the caller. UNKNOWN is never `is_holiday=false`.
 */
export type HolidayLookup =
  | { readonly status: 'KNOWN'; readonly isHoliday: boolean; readonly datasetVersion: string }
  | { readonly status: 'UNKNOWN'; readonly code: 'HOLIDAY_DATA_UNAVAILABLE' };

export interface HolidayCalendar {
  holiday(localDate: string): HolidayLookup;
}

/** Required tenant-level coverage cannot be established; technical failure,
 * never a fake open day, NO_SLOTS, Relay or CALENDAR_UNAVAILABLE. */
export class HolidayCoverageUnavailable extends Error {
  constructor() { super('HOLIDAY_DATA_UNAVAILABLE'); this.name = 'HolidayCoverageUnavailable'; }
}
