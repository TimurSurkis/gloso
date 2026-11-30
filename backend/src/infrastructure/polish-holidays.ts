import type { HolidayCalendar, HolidayLookup } from '../modules/scheduling/domain/holiday-calendar.js';

/** R-06 `pl-statutory-2025-296-r1`, reviewed_at 2026-11-28; supported local
 * years 2025-2028 inclusive. Immutable rules, no runtime fetch. Unknown year
 * is UNKNOWN (technical refusal for that tenant), never `is_holiday=false`.
 * Source: Dz.U. 2025 poz. 296 + Dz.U. 2024 poz. 1965 (24 Dec from 2025).
 */
export const POLISH_HOLIDAY_DATASET_VERSION = 'pl-statutory-2025-296-r1';
export const POLISH_HOLIDAY_MIN_YEAR = 2025;
export const POLISH_HOLIDAY_MAX_YEAR = 2028;

const FIXED: readonly string[] = ['01-01', '01-06', '05-01', '05-03', '08-15', '11-01', '11-11', '12-25', '12-26'];
const datePattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/** Gregorian Meeus/Jones/Butcher integer algorithm (not Orthodox/Julian,
 * no UTC-millisecond arithmetic). */
export function easterSunday(year: number): { month: number; day: number } {
  const a = year % 19; const b = Math.floor(year / 100); const c = year % 100;
  const d = Math.floor(b / 4); const e = b % 4; const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3); const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4); const k = c % 4; const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451); const n = h + l - 7 * m + 114;
  return { month: Math.floor(n / 31), day: (n % 31) + 1 };
}

function isRealDate(value: string): boolean {
  if (!datePattern.test(value) || value.slice(0, 4) === '0000') return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function addDays(iso: string, days: number): string {
  const parsed = new Date(`${iso}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export class PolishHolidayCalendar implements HolidayCalendar {
  /** Shared-set integrity; a corrupted/unavailable shared dataset is a shared
   * dependency, not tenant-specific readiness. */
  readonly datasetVersion = POLISH_HOLIDAY_DATASET_VERSION;

  holiday(localDate: string): HolidayLookup {
    if (typeof localDate !== 'string' || !isRealDate(localDate)) return { status: 'UNKNOWN', code: 'HOLIDAY_DATA_UNAVAILABLE' };
    const year = Number(localDate.slice(0, 4));
    if (!Number.isInteger(year) || year < POLISH_HOLIDAY_MIN_YEAR || year > POLISH_HOLIDAY_MAX_YEAR) {
      return { status: 'UNKNOWN', code: 'HOLIDAY_DATA_UNAVAILABLE' };
    }
    const monthDay = localDate.slice(5);
    const easter = easterSunday(year);
    const easterIso = `${String(year).padStart(4, '0')}-${String(easter.month).padStart(2, '0')}-${String(easter.day).padStart(2, '0')}`;
    const moving = new Set([easterIso, addDays(easterIso, 1), addDays(easterIso, 49), addDays(easterIso, 60)]);
    const isHoliday = FIXED.includes(monthDay) || moving.has(localDate)
      || (monthDay === '12-24' && year >= 2025);
    return { status: 'KNOWN', isHoliday, datasetVersion: POLISH_HOLIDAY_DATASET_VERSION };
  }
}
