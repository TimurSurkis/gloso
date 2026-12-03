import { DateTime } from 'luxon';
import type { CalendarEventContent } from '../domain/calendar-port.js';

/**
 * Canonical Calendar-confirmation SMS body (R-02, R-05 §9). Called only after
 * the visit is proven created. The body is rendered in memory and never stored,
 * logged or echoed. It always marks the visit as confirmed and carries the
 * mandatory request fields (name, contact, vehicle, problem) plus the confirmed
 * Europe/Warsaw visit interval.
 *
 * The first release checks both code points and UTF-16 units against the Twilio
 * body budget. A too-long body is a safe non-send (`NOT_SENT`), never a reason
 * to cancel the already confirmed visit. Real Twilio Unicode/segment rules stay
 * an external validation item.
 */

export const BOOKING_SMS_MAX_CODE_POINTS = 1600;
export const BOOKING_SMS_MAX_UTF16_UNITS = 1600;
const TIMEZONE = 'Europe/Warsaw';

export interface BookingSmsInput {
  readonly content: CalendarEventContent;
  readonly startAt: Date;
  readonly endAt: Date;
}

export type RenderedBookingSms =
  | { readonly status: 'RENDERED'; readonly body: string }
  | { readonly status: 'TOO_LONG' };

function interval(startAt: Date, endAt: Date): string {
  const start = DateTime.fromJSDate(startAt, { zone: TIMEZONE });
  const end = DateTime.fromJSDate(endAt, { zone: TIMEZONE });
  const sameDay = start.hasSame(end, 'day');
  return sameDay
    ? `${start.toFormat('dd.MM.yyyy HH:mm')}-${end.toFormat('HH:mm')}`
    : `${start.toFormat('dd.MM.yyyy HH:mm')}-${end.toFormat('dd.MM.yyyy HH:mm')}`;
}

export function renderBookingSms(input: BookingSmsInput): RenderedBookingSms {
  const vehicle = input.content.vehicle === null
    ? input.content.title
    : `${input.content.vehicle.make} ${input.content.vehicle.model}`.trim();
  const lines = [
    'Gloso: wizyta potwierdzona',
    input.content.customerName === null ? '' : `Klient: ${input.content.customerName}`,
    input.content.contactPhone === null ? '' : `Kontakt: ${input.content.contactPhone}`,
    vehicle === '' ? '' : `Pojazd: ${vehicle}`,
    input.content.details === null ? '' : `Problem: ${input.content.details}`,
    `Termin: ${interval(input.startAt, input.endAt)} (${TIMEZONE})`,
  ].filter((line) => line !== '');
  const body = lines.join('\n');
  if ([...body].length > BOOKING_SMS_MAX_CODE_POINTS || body.length > BOOKING_SMS_MAX_UTF16_UNITS)
    return { status: 'TOO_LONG' };
  return { status: 'RENDERED', body };
}
