import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { DispatchBooking } from '../../src/modules/bookings/application/dispatch-booking.js';
import type { ReconcileRecovery } from '../../src/modules/bookings/application/reconcile-recovery.js';
import type { CalendarEventContent } from '../../src/modules/bookings/domain/calendar-port.js';
import { HttpCalendarPort } from '../../src/infrastructure/http-calendar-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';

const content: CalendarEventContent = { title: 'Gloso visit', details: null, customerName: null, contactPhone: null, vehicle: null };

async function startProvider(): Promise<{ server: Server; base: string }> {
  const server = createMockProviderServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const addr = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

describe('DispatchBooking end-to-end on isolated PostgreSQL + external mock provider', () => {
  it('claims, re-checks busy, issues one createEvent and finalizes COMPLETED', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base));
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, content }, d.permit);
        expect(result).toEqual({ status: 'COMPLETED', operationId: expect.any(String) });
        if (result.status !== 'COMPLETED') throw new Error('unreachable');

        const op = await d.operation(result.operationId);
        expect(op).toMatchObject({ kind: 'BOOKING', status: 'COMPLETED', result_code: 'BOOKED', dispatch_state: 'AUTHORIZED', dispatch_attempt: 1 });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');

        // external provider has exactly one event, no PII persisted in DB
        const state = await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number };
        expect(state.createdEventCount).toBe(1);
        expect(JSON.stringify(op)).not.toContain('Gloso visit');
      } finally { server.close(); }
    });
  });

  it('re-checks busy after authorization: a conflicting slot fails with SLOT_CONFLICT and no insert', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        // pre-existing busy in original calendar
        await fetch(`${base}/__mock__/busy`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ calendarRef: `operation-calendar-1@example.invalid`, startAt: t.startAt.getTime(), endAt: t.endAt.getTime() }) });
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base));
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, content }, d.permit);
        expect(result).toMatchObject({ status: 'FAILED', resultCode: 'SLOT_CONFLICT' });
        expect((await d.operation((result as { operationId: string }).operationId)).result_code).toBe('SLOT_CONFLICT');
        expect((await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number }).createdEventCount).toBe(0);
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('ERROR');
      } finally { server.close(); }
    });
  });

  it('CALENDAR_UNAVAILABLE_BEFORE_CREATE when busy read fails before insert', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        await fetch(`${base}/__mock__/busy-unavailable`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', unavailable: true }) });
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base));
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, content }, d.permit);
        expect(result).toMatchObject({ status: 'FAILED', resultCode: 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' });
        expect((await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number }).createdEventCount).toBe(0);
      } finally { server.close(); }
    });
  });

  it('UNKNOWN create result becomes UNCERTAIN + RECOVERY_REQUIRED with no resend and no gate release', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        await fetch(`${base}/__mock__/next-create`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', outcome: 'UNKNOWN' }) });
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base));
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, content }, d.permit);
        expect(result).toMatchObject({ status: 'UNCERTAIN' });
        const id = (result as { operationId: string }).operationId;
        expect(await d.operation(id)).toMatchObject({ status: 'UNCERTAIN', dispatch_attempt: 1 });
        expect(await d.session(t)).toMatchObject({ handling_state: 'UNCERTAIN' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: id });
        expect((await d.alerts(t.tenantId)).map((a) => a.code)).toEqual(['CALENDAR_OUTCOME_UNKNOWN']);
        // no second insert on retry path: provider still has no event
        expect((await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number }).createdEventCount).toBe(0);
      } finally { server.close(); }
    });
  });

  it('UNKNOWN triggers read-only auto reconciliation after UNKNOWN without a second insert', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        await fetch(`${base}/__mock__/next-create`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', outcome: 'UNKNOWN' }) });
        const afterUnknown = vi.fn(async () => []);
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base),
          { afterUnknown } as unknown as ReconcileRecovery);
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, content }, d.permit);
        expect(result).toMatchObject({ status: 'UNCERTAIN' });
        const id = (result as { operationId: string }).operationId;
        // fire-and-forget; let microtasks flush
        await new Promise((r) => setTimeout(r, 10));
        expect(afterUnknown).toHaveBeenCalledTimes(1);
        expect(afterUnknown).toHaveBeenCalledWith(t.tenantId, id);
        // no second insert issued
        expect((await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number }).createdEventCount).toBe(0);
      } finally { server.close(); }
    });
  });

  it('proven REJECTED_NO_CREATE becomes FAILED REJECTED_NO_EFFECT and releases the gate', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        await fetch(`${base}/__mock__/next-create`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', outcome: 'REJECTED_NO_CREATE' }) });
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base));
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, content }, d.permit);
        expect(result).toMatchObject({ status: 'FAILED', resultCode: 'REJECTED_NO_EFFECT' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
      } finally { server.close(); }
    });
  });
});
