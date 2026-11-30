import { describe, expect, it } from 'vitest';
import { HolidayCoverageUnavailable } from '../../src/modules/scheduling/domain/holiday-calendar.js';
import type { HolidayCalendar } from '../../src/modules/scheduling/domain/holiday-calendar.js';
import { InvalidScheduleInput } from '../../src/modules/scheduling/domain/schedule.js';
import type { Schedule, WeeklySchedule, WorkingInterval } from '../../src/modules/scheduling/domain/schedule.js';
import { findAvailableSlots } from '../../src/modules/scheduling/application/find-slots.js';
import type { SlotSearchInput } from '../../src/modules/scheduling/application/find-slots.js';

const emptyWeek = (): WeeklySchedule => ({ '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] });
function schedule(overrides: Partial<WeeklySchedule> = {}, exceptions: Schedule['exceptions'] = []): Schedule {
  return { weekly: { ...emptyWeek(), ...overrides }, exceptions };
}
const interval = (start: string, end: string): WorkingInterval => ({ start, end });
const known = (isHoliday: boolean): HolidayCalendar => ({
  holiday: () => ({ status: 'KNOWN', isHoliday, datasetVersion: 'fixture' }),
});
const unknownHolidays: HolidayCalendar = {
  holiday: () => ({ status: 'UNKNOWN', code: 'HOLIDAY_DATA_UNAVAILABLE' }),
};

const base: SlotSearchInput = { now: new Date('2026-11-30T07:00:00.000Z'), schedule: schedule({ '1': [interval('08:00', '12:00')] }),
  holidays: known(false), closeOnPublicHolidays: false, minimumLeadMinutes: 0, horizonDays: 1,
  slotStepMinutes: 30, bufferMinutes: 0, durationMinutes: 60, busy: [] };
const search = (overrides: Partial<SlotSearchInput> = {}) => findAvailableSlots({ ...base, ...overrides });
const starts = (result: ReturnType<typeof findAvailableSlots>): string[] =>
  result.status === 'AVAILABLE' ? result.slots.map((slot) => slot.start.toISOString()) : [];

describe('findAvailableSlots: grid, lead, duration, horizon', () => {
  it('uses local 00:00 grid, honours minimum lead and keeps full service duration', () => {
    const result = search({ minimumLeadMinutes: 60, durationMinutes: 90 });
    expect(starts(result)).toEqual(['2026-11-30T08:00:00.000Z', '2026-11-30T08:30:00.000Z',
      '2026-11-30T09:00:00.000Z', '2026-11-30T09:30:00.000Z']);
    if (result.status !== 'AVAILABLE') throw new Error('expected slots');
    expect(result.slots.every((slot) => slot.end.getTime() - slot.start.getTime() === 90 * 60_000)).toBe(true);
    expect(result.slots.at(-1)?.end.toISOString()).toBe('2026-11-30T11:00:00.000Z');
  });

  it('does not round a non-grid service duration to the step', () => {
    const result = search({ durationMinutes: 45 });
    expect(starts(result)).toEqual(['2026-11-30T07:00:00.000Z', '2026-11-30T07:30:00.000Z',
      '2026-11-30T08:00:00.000Z', '2026-11-30T08:30:00.000Z', '2026-11-30T09:00:00.000Z',
      '2026-11-30T09:30:00.000Z', '2026-11-30T10:00:00.000Z']);
    if (result.status !== 'AVAILABLE') throw new Error('expected slots');
    expect(result.slots.every((slot) => slot.end.getTime() - slot.start.getTime() === 45 * 60_000)).toBe(true);
  });

  it('searches to the end of the inclusive local horizon and never past it', () => {
    const result = search({ now: new Date('2026-12-01T09:00:00.000Z'), horizonDays: 1, durationMinutes: 120,
      schedule: schedule({ '2': [interval('08:00', '12:00')], '3': [interval('08:00', '12:00')],
        '4': [interval('08:00', '12:00')] }), slotStepMinutes: 60 });
    // 2026-12-01 (Tue) 10:00 local start; 2026-12-02 (Wed) 08:00..10:00;
    // 2026-12-03 (Thu) is outside today + horizon_days.
    expect(starts(result)).toEqual(['2026-12-01T09:00:00.000Z', '2026-12-02T07:00:00.000Z',
      '2026-12-02T08:00:00.000Z', '2026-12-02T09:00:00.000Z']);
    if (result.status !== 'AVAILABLE') throw new Error('expected slots');
    expect(result.slots.at(-1)?.end.toISOString()).toBe('2026-12-02T11:00:00.000Z'); // local 12:00 boundary
  });

  it('allows a visit ending exactly at local 24:00 but never crosses midnight', () => {
    const evening = schedule({ '2': [interval('22:00', '24:00')] });
    const fits = search({ now: new Date('2026-12-01T07:00:00.000Z'), schedule: evening, slotStepMinutes: 60,
      durationMinutes: 120 });
    expect(starts(fits)).toEqual(['2026-12-01T21:00:00.000Z']);
    if (fits.status !== 'AVAILABLE') throw new Error('expected slots');
    expect(fits.slots[0]?.end.toISOString()).toBe('2026-12-01T23:00:00.000Z'); // local 24:00
    expect(search({ now: new Date('2026-12-01T07:00:00.000Z'), schedule: evening, slotStepMinutes: 60,
      durationMinutes: 180 })).toEqual({ status: 'NO_SLOTS' });
  });
});

describe('findAvailableSlots: buffer and busy half-open intervals', () => {
  it('treats busy intervals as half-open and applies buffer only between visits', () => {
    const busy = [{ start: new Date('2026-11-30T09:00:00.000Z'), end: new Date('2026-11-30T09:30:00.000Z') }]; // 10:00-10:30 local
    const result = search({ durationMinutes: 30, busy, bufferMinutes: 30 });
    expect(starts(result)).toEqual(['2026-11-30T07:00:00.000Z', '2026-11-30T07:30:00.000Z',
      '2026-11-30T08:00:00.000Z', '2026-11-30T10:00:00.000Z', '2026-11-30T10:30:00.000Z']);
    expect(starts(result)).not.toContain('2026-11-30T09:30:00.000Z'); // 10:30 local, inside buffer
  });

  it('does not trim the last slot at the workday end because of a buffer', () => {
    const result = search({ schedule: schedule({ '1': [interval('08:00', '10:00')] }), durationMinutes: 60,
      bufferMinutes: 120 });
    expect(starts(result)).toEqual(['2026-11-30T07:00:00.000Z', '2026-11-30T07:30:00.000Z',
      '2026-11-30T08:00:00.000Z']);
    if (result.status !== 'AVAILABLE') throw new Error('expected slots');
    expect(result.slots.at(-1)?.end.toISOString()).toBe('2026-11-30T09:00:00.000Z'); // local 10:00
  });

  it('allows adjacent visits with zero buffer and blocks the exact busy span', () => {
    const busy = [{ start: new Date('2026-11-30T09:00:00.000Z'), end: new Date('2026-11-30T10:00:00.000Z') }]; // 10:00-11:00 local
    const result = search({ slotStepMinutes: 60, busy });
    expect(starts(result)).toEqual(['2026-11-30T07:00:00.000Z', '2026-11-30T08:00:00.000Z',
      '2026-11-30T10:00:00.000Z']);
  });
});

describe('findAvailableSlots: schedule priority and holiday policy', () => {
  const christmasEve = new Date('2026-12-24T23:00:00.000Z'); // local 2026-12-25 00:00
  const friday = schedule({ '5': [interval('08:00', '12:00')] });

  it('closes a public holiday by default and reopens it only with an explicit exception', () => {
    expect(search({ now: christmasEve, schedule: friday, holidays: known(true), closeOnPublicHolidays: true }))
      .toEqual({ status: 'NO_SLOTS' });
    const reopened = search({ now: christmasEve, holidays: known(true), closeOnPublicHolidays: true,
      schedule: schedule({}, [{ date: '2026-12-25', intervals: [interval('08:00', '12:00')] }]) });
    expect(starts(reopened)).toHaveLength(7);
  });

  it('an explicit closed exception overrides an open weekly day', () => {
    expect(search({ now: christmasEve, holidays: known(false), closeOnPublicHolidays: false,
      schedule: schedule({ '5': [interval('08:00', '12:00')] }, [{ date: '2026-12-25', intervals: [] }]) }))
      .toEqual({ status: 'NO_SLOTS' });
  });

  it('does not consult holiday data when close_on_public_holidays=false', () => {
    const result = search({ now: christmasEve, schedule: friday, holidays: unknownHolidays, closeOnPublicHolidays: false });
    expect(starts(result)).toHaveLength(7);
  });

  it('UNKNOWN required holiday data is a technical refusal, not NO_SLOTS', () => {
    expect(() => search({ now: christmasEve, holidays: unknownHolidays, closeOnPublicHolidays: true }))
      .toThrow(HolidayCoverageUnavailable);
  });
});

describe('findAvailableSlots: Europe/Warsaw DST components', () => {
  it('spring forward: 02:00-03:00 does not exist, 02:30-04:00 contains only 03:00-04:00', () => {
    const now = new Date('2027-03-27T23:00:00.000Z'); // local 2027-03-28 00:00 CET
    const absent = schedule({}, [{ date: '2027-03-28', intervals: [interval('02:00', '03:00')] }]);
    expect(search({ now, schedule: absent, slotStepMinutes: 30, durationMinutes: 30 })).toEqual({ status: 'NO_SLOTS' });

    const narrowed = schedule({}, [{ date: '2027-03-28', intervals: [interval('02:30', '04:00')] }]);
    const result = search({ now, schedule: narrowed, slotStepMinutes: 30, durationMinutes: 30 });
    expect(starts(result)).toEqual(['2027-03-28T01:00:00.000Z', '2027-03-28T01:30:00.000Z']); // local 03:00, 03:30 CEST

    const wide = schedule({}, [{ date: '2027-03-28', intervals: [interval('01:00', '04:00')] }]);
    expect(starts(search({ now, schedule: wide, slotStepMinutes: 60, durationMinutes: 60 })))
      .toEqual(['2027-03-28T00:00:00.000Z', '2027-03-28T01:00:00.000Z']);
  });

  it('fall back: 02:15-02:45 is two separate 30-minute components', () => {
    const now = new Date('2027-10-30T22:00:00.000Z'); // local 2027-10-31 00:00 CEST
    const scheduleValue = schedule({}, [{ date: '2027-10-31', intervals: [interval('02:15', '02:45')] }]);
    const result = search({ now, schedule: scheduleValue, slotStepMinutes: 15, durationMinutes: 30 });
    expect(starts(result)).toEqual(['2027-10-31T00:15:00.000Z', '2027-10-31T01:15:00.000Z']); // 02:15 CEST / 02:15 CET
  });

  it('fall back: a wide 01:00-04:00 window is continuous for 240 elapsed minutes', () => {
    const now = new Date('2027-10-30T22:00:00.000Z');
    const wide = schedule({}, [{ date: '2027-10-31', intervals: [interval('01:00', '04:00')] }]);
    expect(starts(search({ now, schedule: wide, slotStepMinutes: 60, durationMinutes: 60 })))
      .toEqual(['2027-10-30T23:00:00.000Z', '2027-10-31T00:00:00.000Z',
        '2027-10-31T01:00:00.000Z', '2027-10-31T02:00:00.000Z']);
  });
});

describe('findAvailableSlots: strict input', () => {
  it('rejects non-contract parameters, invalid busy intervals and 24:00 as a start', () => {
    expect(() => search({ slotStepMinutes: 0 })).toThrow(InvalidScheduleInput);
    expect(() => search({ durationMinutes: 0 })).toThrow(InvalidScheduleInput);
    expect(() => search({ busy: [{ start: new Date('2026-11-30T09:00:00.000Z'), end: new Date('2026-11-30T09:00:00.000Z') }] }))
      .toThrow(InvalidScheduleInput);
    expect(() => search({ schedule: schedule({ '1': [interval('24:00', '24:00')] }) }))
      .toThrow(InvalidScheduleInput);
  });
});
