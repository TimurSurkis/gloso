import { describe, expect, it } from 'vitest';
import { PolishHolidayCalendar, POLISH_HOLIDAY_DATASET_VERSION, easterSunday } from '../../src/infrastructure/polish-holidays.js';
import { checkHolidayCoverage } from '../../src/modules/scheduling/application/holiday-coverage.js';
import { HolidayCoverageUnavailable } from '../../src/modules/scheduling/domain/holiday-calendar.js';
import type { HolidayCalendar, HolidayLookup } from '../../src/modules/scheduling/domain/holiday-calendar.js';

const calendar = new PolishHolidayCalendar();

describe('PolishHolidayCalendar R-06 pl-statutory-2025-296-r1', () => {
  it('computes Gregorian Western Easter (Meeus/Jones/Butcher) and moving dates', () => {
    const table = { 2025: ['2025-04-20', '2025-04-21', '2025-06-08', '2025-06-19'],
      2026: ['2026-04-05', '2026-04-06', '2026-05-24', '2026-06-04'],
      2027: ['2027-03-28', '2027-03-29', '2027-05-16', '2027-05-27'],
      2028: ['2028-04-16', '2028-04-17', '2028-06-04', '2028-06-15'] } as const;
    for (const [year, dates] of Object.entries(table)) {
      const easter = easterSunday(Number(year));
      expect(`${year}-${String(easter.month).padStart(2, '0')}-${String(easter.day).padStart(2, '0')}`).toBe(dates[0]);
      for (const date of dates) expect(calendar.holiday(date)).toMatchObject({ status: 'KNOWN', isHoliday: true });
    }
  });

  it('knows the fixed dates in every supported year; ordinary Sundays are not extra holidays', () => {
    for (let year = 2025; year <= 2028; year += 1) {
      for (const day of ['01-01', '01-06', '05-01', '05-03', '08-15', '11-01', '11-11', '12-25', '12-26']) {
        expect(calendar.holiday(`${year}-${day}`)).toMatchObject({ status: 'KNOWN', isHoliday: true });
      }
      expect(calendar.holiday(`${year}-07-22`)).toMatchObject({ status: 'KNOWN', isHoliday: false }); // not a holiday
      expect(calendar.holiday(`${year}-05-02`)).toMatchObject({ status: 'KNOWN', isHoliday: false });
      expect(calendar.holiday(`${year}-12-31`)).toMatchObject({ status: 'KNOWN', isHoliday: false });
    }
  });

  it('24 Dec: holiday from 2025; 2024 unknown year; dataset version', () => {
    expect(calendar.holiday('2025-12-24')).toMatchObject({ status: 'KNOWN', isHoliday: true });
    expect(calendar.holiday('2024-12-24')).toEqual({ status: 'UNKNOWN', code: 'HOLIDAY_DATA_UNAVAILABLE' });
    expect(calendar.holiday('2026-12-24')).toMatchObject({ status: 'KNOWN', isHoliday: true, datasetVersion: POLISH_HOLIDAY_DATASET_VERSION });
    expect(POLISH_HOLIDAY_DATASET_VERSION).toBe('pl-statutory-2025-296-r1');
  });

  it('unknown years 2024/2029, invalid/leap dates are UNKNOWN, never false', () => {
    for (const date of ['2024-01-01', '2029-01-01', '2023-12-31', '2030-06-01', '2025-02-29', '2024-02-30', '2026-13-01',
      '2026-00-10', '2026-02-00', '0000-01-01', 'not-a-date', '2026-1-1', '', '2026-01-01T00:00:00Z']) {
      expect(calendar.holiday(date)).toEqual({ status: 'UNKNOWN', code: 'HOLIDAY_DATA_UNAVAILABLE' });
    }
    expect(calendar.holiday('2028-02-29')).toMatchObject({ status: 'KNOWN', isHoliday: false }); // real leap day, supported year
  });
});

describe('checkHolidayCoverage (tenant-level, today..today+horizon, Warsaw)', () => {
  const known = (isHoliday: boolean): HolidayLookup => ({ status: 'KNOWN', isHoliday, datasetVersion: POLISH_HOLIDAY_DATASET_VERSION });
  const input = (overrides: Partial<Parameters<typeof checkHolidayCoverage>[0]> = {}) => ({
    now: new Date('2026-11-30T10:00:00.000Z'), horizonDays: 14, closeOnPublicHolidays: true,
    exceptionDates: [] as string[], calendar, ...overrides });

  it('requires every local date today..today+horizon inclusive in Europe/Warsaw', () => {
    const seen: string[] = [];
    const spy: HolidayCalendar = { holiday: (d) => { seen.push(d); return known(false); } };
    checkHolidayCoverage(input({ calendar: spy, horizonDays: 3 }));
    expect(seen).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']);
  });

  it('local Warsaw date at UTC boundary differs from UTC date', () => {
    const seen: string[] = [];
    const spy: HolidayCalendar = { holiday: (d) => { seen.push(d); return known(false); } };
    // 23:30 UTC on 30 Nov == 00:30 local 1 Dec (CET +1)
    checkHolidayCoverage(input({ now: new Date('2026-11-30T23:30:00.000Z'), calendar: spy, horizonDays: 1 }));
    expect(seen).toEqual(['2026-12-01', '2026-12-02']);
  });

  it('explicit date exception fully defines a date; no holiday lookup', () => {
    const seen: string[] = [];
    const spy: HolidayCalendar = { holiday: (d) => { seen.push(d); return known(true); } };
    // 2026-12-25 would be a holiday; explicit exception skips lookup entirely
    checkHolidayCoverage(input({ now: new Date('2026-12-24T10:00:00.000Z'), horizonDays: 2,
      exceptionDates: ['2026-12-25'], calendar: spy }));
    expect(seen).toEqual(['2026-12-24', '2026-12-26']);
  });

  it('close_on_public_holidays=false skips holiday lookup entirely', () => {
    const spy: HolidayCalendar = { holiday: () => { throw new Error('must not be called'); } };
    checkHolidayCoverage(input({ closeOnPublicHolidays: false, calendar: spy }));
  });

  it('unknown required year / corrupt shared set / broken adapter => HolidayCoverageUnavailable', () => {
    expect(() => checkHolidayCoverage(input({ now: new Date('2028-12-30T10:00:00.000Z'), horizonDays: 14 }))).toThrow(HolidayCoverageUnavailable);
    const broken: HolidayCalendar = { holiday: () => ({ status: 'UNKNOWN', code: 'HOLIDAY_DATA_UNAVAILABLE' }) };
    expect(() => checkHolidayCoverage(input({ calendar: broken }))).toThrow(HolidayCoverageUnavailable);
    const throwing: HolidayCalendar = { holiday: () => { throw new Error('corrupt'); } };
    expect(() => checkHolidayCoverage(input({ calendar: throwing }))).toThrow(HolidayCoverageUnavailable);
  });
});
