import { HolidayCoverageUnavailable } from './holiday-calendar.js';
import type { HolidayCalendar } from './holiday-calendar.js';

/** First release interprets every local clock reading in Europe/Warsaw. */
export const SCHEDULING_TIMEZONE = 'Europe/Warsaw';

export interface WorkingInterval { readonly start: string; readonly end: string }
export type WeeklySchedule = Readonly<Record<'1' | '2' | '3' | '4' | '5' | '6' | '7', readonly WorkingInterval[]>>;
export interface ScheduleException { readonly date: string; readonly intervals: readonly WorkingInterval[] }
export interface Schedule { readonly weekly: WeeklySchedule; readonly exceptions: readonly ScheduleException[] }

export class InvalidScheduleInput extends Error {
  constructor(readonly code: 'INVALID_SCHEDULE_INPUT' = 'INVALID_SCHEDULE_INPUT') {
    super(code); this.name = 'InvalidScheduleInput';
  }
}

const timePattern = /^(?:(?:[01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/;

/** Local minute of day `0..1439`; `24:00` is only a valid end boundary. */
export function localMinute(value: string): number | null {
  if (!timePattern.test(value)) return null;
  const [hour, minute] = value.split(':');
  const h = Number(hour); const m = Number(minute);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h === 24) return 1440;
  return h * 60 + m;
}

/**
 * Priority (D-077): explicit date exception -> public holiday when the policy
 * is enabled -> weekly schedule. An exception fully defines its date, so a
 * holiday is not looked up for it. UNKNOWN holiday data is a technical refusal,
 * never a fake open day or NO_SLOTS.
 */
export function resolveWorkingIntervals(date: string, schedule: Schedule, closeOnPublicHolidays: boolean,
  holidays: HolidayCalendar): readonly WorkingInterval[] {
  const weekday = isoWeekday(date);
  const exception = schedule.exceptions.find((value) => value.date === date);
  if (exception !== undefined) {
    validateIntervals(exception.intervals);
    return exception.intervals;
  }
  if (closeOnPublicHolidays) {
    const lookup = holidays.holiday(date);
    if (lookup.status !== 'KNOWN') throw new HolidayCoverageUnavailable();
    if (lookup.isHoliday) return [];
  }
  const key = String(weekday) as keyof WeeklySchedule;
  const intervals = schedule.weekly[key];
  if (intervals === undefined) throw new InvalidScheduleInput();
  validateIntervals(intervals);
  return intervals;
}

/** ISO weekday 1..7 without a timezone library: the date is a local calendar
 * label, and its weekday is identical in UTC. */
function isoWeekday(date: string): number {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date) || date.slice(0, 4) === '0000') throw new InvalidScheduleInput();
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new InvalidScheduleInput();
  const day = parsed.getUTCDay();
  return day === 0 ? 7 : day;
}

function validateIntervals(intervals: readonly WorkingInterval[]): void {
  for (const interval of intervals) {
    const start = localMinute(interval.start);
    const end = localMinute(interval.end);
    if (start === null || end === null || start >= end) throw new InvalidScheduleInput();
  }
}
