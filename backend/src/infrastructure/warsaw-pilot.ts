import { DateTime } from 'luxon';
import type { PilotCalendar } from '../modules/access/application/manage-pilot.js';

/** D-076: calendar days, spring gap shifted forward, later repeated instant.
 * This policy is NOT used to repair ambiguous/nonexistent appointment times.
 */
export class WarsawPilotCalendar implements PilotCalendar {
  endAfter14Days(activatedAt: Date): Date {
    const start = DateTime.fromJSDate(activatedAt, { zone: 'Europe/Warsaw' });
    const target = start.plus({ days: 14 });
    const end = target.getPossibleOffsets().sort((a, b) => a.toMillis() - b.toMillis()).at(-1);
    if (!start.isValid || end === undefined || !end.isValid || start.year < 1 || end.year > 9999 || end <= start) {
      throw new Error('PILOT_CALENDAR_UNAVAILABLE');
    }
    return end.toJSDate();
  }
}
