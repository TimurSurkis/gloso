import { DateTime } from 'luxon';
import type { HolidayCalendar } from '../domain/holiday-calendar.js';
import { InvalidScheduleInput, SCHEDULING_TIMEZONE, localMinute, resolveWorkingIntervals } from '../domain/schedule.js';
import type { Schedule, WorkingInterval } from '../domain/schedule.js';

const MINUTE = 60_000;

export interface BusyInterval { readonly start: Date; readonly end: Date }
export interface Slot { readonly start: Date; readonly end: Date }

export interface SlotSearchInput {
  /** Fresh trusted instant; `today` is its Europe/Warsaw local date. */
  readonly now: Date;
  readonly schedule: Schedule;
  readonly holidays: HolidayCalendar;
  readonly closeOnPublicHolidays: boolean;
  readonly minimumLeadMinutes: number;
  readonly horizonDays: number;
  readonly slotStepMinutes: number;
  readonly bufferMinutes: number;
  /** Full configured service duration; never rounded to the grid. */
  readonly durationMinutes: number;
  /** Blocking [start,end) intervals already read from Calendar (opaque/transparent filtered by adapter). */
  readonly busy: readonly BusyInterval[];
}

export type SlotSearchResult = { readonly status: 'AVAILABLE'; readonly slots: readonly Slot[] }
  | { readonly status: 'NO_SLOTS' };

interface Component { start: number; end: number }
interface DayScan { readonly instants: Map<number, number[]>; readonly components: readonly Component[] }

/**
 * R-04/D-044..D-050/D-074/D-077 slot search. Half-open intervals; candidate
 * `[start,end)` must fit one continuous UTC component of one local working
 * interval (DST safe), respect minimum lead and the inclusive local horizon,
 * and not conflict with `[busy.start-buffer, busy.end+buffer)`. Buffer is only
 * between visits: it never trims the workday end. No slots are stored.
 */
export function findAvailableSlots(input: SlotSearchInput): SlotSearchResult {
  validateInput(input);
  const zone = SCHEDULING_TIMEZONE;
  const localNow = DateTime.fromJSDate(input.now, { zone });
  const today = localNow.startOf('day');
  if (!today.isValid) throw new InvalidScheduleInput();
  const horizonEnd = today.plus({ days: input.horizonDays + 1 }).startOf('day').toMillis();
  const leadMs = input.now.getTime() + input.minimumLeadMinutes * MINUTE;
  const durationMs = input.durationMinutes * MINUTE;
  const bufferMs = input.bufferMinutes * MINUTE;
  const busy = input.busy.map((value) => ({ start: value.start.getTime(), end: value.end.getTime() }));
  const found = new Set<number>();

  for (let offset = 0; offset <= input.horizonDays; offset += 1) {
    const day = today.plus({ days: offset });
    const date = day.toISODate();
    if (date === null) throw new InvalidScheduleInput();
    const intervals = resolveWorkingIntervals(date, input.schedule, input.closeOnPublicHolidays, input.holidays);
    if (intervals.length === 0) continue;
    const scan = scanLocalDay(date, day, intervals);

    for (let label = 0; label < 1440; label += input.slotStepMinutes) {
      const starts = scan.instants.get(label);
      if (starts === undefined) continue;
      for (const start of starts) {
        const end = start + durationMs;
        if (start < leadMs || end > horizonEnd) continue;
        if (!scan.components.some((component) => start >= component.start && end <= component.end)) continue;
        if (busy.some((value) => start < value.end + bufferMs && end > value.start - bufferMs)) continue;
        found.add(start);
      }
    }
  }

  const slots = [...found].sort((a, b) => a - b).map((start) => ({ start: new Date(start), end: new Date(start + durationMs) }));
  return slots.length === 0 ? { status: 'NO_SLOTS' } : { status: 'AVAILABLE', slots };
}

/**
 * Converts local clock readings to concrete UTC instants. Iterating UTC
 * minutes is equivalent to the normative "set of UTC moments whose local
 * showing is in [a,b)" and keeps repeated local labels distinct. The ±3 h
 * window covers every Europe/Warsaw offset; the contract does not depend on
 * scanning the whole horizon minute by minute.
 */
function scanLocalDay(date: string, day: DateTime, intervals: readonly WorkingInterval[]): DayScan {
  const windowStart = day.startOf('day').toUTC().minus({ hours: 3 }).toMillis();
  const windowEnd = day.plus({ days: 1 }).startOf('day').toUTC().plus({ hours: 3 }).toMillis();
  const instants = new Map<number, number[]>();
  const entries: { ms: number; minute: number }[] = [];
  for (let ms = windowStart; ms < windowEnd; ms += MINUTE) {
    const local = DateTime.fromMillis(ms, { zone: SCHEDULING_TIMEZONE });
    if (local.toISODate() !== date) continue;
    const minute = local.hour * 60 + local.minute;
    entries.push({ ms, minute });
    const values = instants.get(minute);
    if (values === undefined) instants.set(minute, [ms]); else values.push(ms);
  }

  const components: Component[] = [];
  for (const interval of intervals) {
    const start = localMinute(interval.start);
    const end = localMinute(interval.end);
    if (start === null || end === null || start >= end) throw new InvalidScheduleInput();
    let current: Component | undefined;
    for (const entry of entries) {
      if (entry.minute < start || entry.minute >= end) continue;
      if (current !== undefined && entry.ms === current.end) current.end = entry.ms + MINUTE;
      else {
        if (current !== undefined) components.push(current);
        current = { start: entry.ms, end: entry.ms + MINUTE };
      }
    }
    if (current !== undefined) components.push(current);
  }
  return { instants, components };
}

function validateInput(input: SlotSearchInput): void {
  if (!Number.isFinite(input.now.getTime())) throw new InvalidScheduleInput();
  if (!integer(input.minimumLeadMinutes, 0, 10_080) || !integer(input.horizonDays, 1, 365)
    || !integer(input.slotStepMinutes, 1, 1440) || !integer(input.bufferMinutes, 0, 1440)
    || !integer(input.durationMinutes, 1, 1440)) throw new InvalidScheduleInput();
  if (typeof input.closeOnPublicHolidays !== 'boolean') throw new InvalidScheduleInput();
  for (const value of input.busy) {
    if (!Number.isFinite(value.start.getTime()) || !Number.isFinite(value.end.getTime())
      || value.start.getTime() >= value.end.getTime()) throw new InvalidScheduleInput();
  }
}

function integer(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}
