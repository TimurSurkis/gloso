import { describe, expect, it } from 'vitest';
import { renderBookingSms } from '../../src/modules/bookings/application/booking-sms.js';
import type { CalendarEventContent } from '../../src/modules/bookings/domain/calendar-port.js';

const content: CalendarEventContent = {
  title: 'Toyota Corolla', details: 'Wymiana klockow hamulcowych',
  customerName: 'Anna Kowalska', contactPhone: '+48501234567',
  vehicle: { make: 'Toyota', model: 'Corolla' },
};

describe('canonical Calendar-confirmation SMS renderer', () => {
  it('marks the visit confirmed and includes the mandatory fields in Europe/Warsaw', () => {
    const rendered = renderBookingSms({ content, startAt: new Date('2026-12-01T09:00:00Z'),
      endAt: new Date('2026-12-01T10:00:00Z') });
    expect(rendered.status).toBe('RENDERED');
    if (rendered.status !== 'RENDERED') throw new Error('unreachable');
    expect(rendered.body).toContain('Gloso: wizyta potwierdzona');
    expect(rendered.body).toContain('Klient: Anna Kowalska');
    expect(rendered.body).toContain('Kontakt: +48501234567');
    expect(rendered.body).toContain('Pojazd: Toyota Corolla');
    expect(rendered.body).toContain('Problem: Wymiana klockow hamulcowych');
    // Winter: UTC+1, so 09:00Z is 10:00 local.
    expect(rendered.body).toContain('Termin: 01.12.2026 10:00-11:00 (Europe/Warsaw)');
  });

  it('uses the summer offset and shortens a same-local-day interval to only the end clock', () => {
    const rendered = renderBookingSms({ content: { ...content, details: null },
      startAt: new Date('2026-07-01T22:30:00Z'), endAt: new Date('2026-07-02T00:30:00Z') });
    if (rendered.status !== 'RENDERED') throw new Error('unreachable');
    // Summer: UTC+2 -> both instants are on 02.07 local, so only the end clock is repeated.
    expect(rendered.body).toContain('Termin: 02.07.2026 00:30-02:30 (Europe/Warsaw)');
    expect(rendered.body).not.toContain('Problem:');
  });

  it('prints both dates when the visit crosses a local midnight', () => {
    const rendered = renderBookingSms({ content: { ...content, details: null },
      startAt: new Date('2026-07-01T22:30:00Z'), endAt: new Date('2026-07-02T22:30:00Z') });
    if (rendered.status !== 'RENDERED') throw new Error('unreachable');
    expect(rendered.body).toContain('Termin: 02.07.2026 00:30-03.07.2026 00:30 (Europe/Warsaw)');
  });

  it('falls back to the title when the structured vehicle is absent and omits null fields', () => {
    const rendered = renderBookingSms({ content: { title: 'VW Golf', details: null,
      customerName: null, contactPhone: null, vehicle: null },
      startAt: new Date('2026-12-01T09:00:00Z'), endAt: new Date('2026-12-01T10:00:00Z') });
    if (rendered.status !== 'RENDERED') throw new Error('unreachable');
    expect(rendered.body).toContain('Pojazd: VW Golf');
    expect(rendered.body).not.toContain('Klient:');
    expect(rendered.body).not.toContain('Kontakt:');
  });

  it('refuses an over-budget body without truncating it', () => {
    const long = renderBookingSms({ content: { ...content, details: 'a'.repeat(1600) },
      startAt: new Date('2026-12-01T09:00:00Z'), endAt: new Date('2026-12-01T10:00:00Z') });
    expect(long).toEqual({ status: 'TOO_LONG' });

    // 900 emoji = 900 code points but 1800 UTF-16 units, so the UTF-16 budget trips first.
    const wide = renderBookingSms({ content: { ...content, details: '😀'.repeat(900) },
      startAt: new Date('2026-12-01T09:00:00Z'), endAt: new Date('2026-12-01T10:00:00Z') });
    expect(wide).toEqual({ status: 'TOO_LONG' });
  });
});
