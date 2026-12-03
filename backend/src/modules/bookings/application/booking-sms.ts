import { DateTime } from 'luxon';
import { checkSmsBody } from '../../relay/domain/sms-body.js';
import type { RenderedSms } from '../../relay/domain/sms-body.js';
import type { CalendarEventContent } from '../domain/calendar-port.js';

/**
 * Canonical Calendar-confirmation SMS body (R-02, R-05 §9). Called only after
 * the visit is proven created. The body is rendered in memory and never stored,
 * logged or echoed. It always marks the visit as confirmed and carries the
 * mandatory request fields (name, contact, vehicle, problem) plus the confirmed
 * Europe/Warsaw visit interval.
 *
 * A body beyond the shared SMS budget is a safe non-send (`NOT_SENT`).
 */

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

export function renderBookingSms(input: BookingSmsInput): RenderedSms {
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
  return checkSmsBody(lines.join('\n'));
}
