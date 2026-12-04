import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { DispatchBooking } from '../../src/modules/bookings/application/dispatch-booking.js';
import type { ReconcileRecovery } from '../../src/modules/bookings/application/reconcile-recovery.js';
import type { CalendarEventContent } from '../../src/modules/bookings/domain/calendar-port.js';
import { HttpCalendarPort } from '../../src/infrastructure/http-calendar-port.js';
import { HttpSmsPort } from '../../src/infrastructure/http-sms-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';

const content: CalendarEventContent = { title: 'Gloso visit', details: null, customerName: null, contactPhone: null, vehicle: null };
const staffContent: CalendarEventContent = { title: 'Toyota Corolla', details: 'Wymiana klockow',
  customerName: 'Anna Kowalska', contactPhone: '+48501234567', vehicle: { make: 'Toyota', model: 'Corolla' } };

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
        expect(result).toEqual({ status: 'COMPLETED', operationId: expect.any(String), notificationStatus: 'PENDING' });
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

  it('does not insert a conflicting slot and books a different slot in the same call', async () => {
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

        const nextSlot = { serviceId: t.serviceId, configVersion: t.configVersion,
          startAt: t.endAt, endAt: new Date(t.endAt.getTime() + 3_600_000) };
        expect(await dispatch.execute({ trusted: d.context(t), slot: nextSlot, content }, d.permit))
          .toMatchObject({ status: 'COMPLETED' });
        expect(await (await fetch(`${base}/__mock__/state`)).json())
          .toMatchObject({ createAttempts: 1, createdEventCount: 1 });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
      } finally { server.close(); }
    });
  });

  it('keeps calendars, notification recipients and recovery isolated across tenants', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const blocked = await d.makeTenant();
        const first = await d.makeTenant();
        const second = await d.makeTenant();
        await d.client.query(`UPDATE tenant_config SET employee_phone=$1,sms_profile_ref=$2 WHERE tenant_id=$3`,
          ['+15005550001', 'sender-one', first.tenantId]);
        await d.client.query(`UPDATE tenant_config SET employee_phone=$1,sms_profile_ref=$2 WHERE tenant_id=$3`,
          ['+15005550002', 'sender-two', second.tenantId]);
        const deliveries: { recipient: string; senderProfileRef: string }[] = [];
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base), undefined, {
          sms: { async send({ recipient, senderProfileRef }) {
            deliveries.push({ recipient, senderProfileRef });
            return { status: 'ACCEPTED' };
          } },
        });
        const book = (tenant: typeof first) => dispatch.execute({ trusted: d.context(tenant),
          slot: d.booking(tenant, { startAt: blocked.startAt, endAt: blocked.endAt }), content: staffContent }, d.permit);
        const script = await fetch(`${base}/__mock__/next-create`, { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', outcome: 'HTTP_503_AFTER_INSERT' }) });
        expect(script.ok).toBe(true);
        await script.body?.cancel();
        expect(await book(blocked)).toMatchObject({ status: 'UNCERTAIN' });
        const recovery = await d.bookingGate(blocked.tenantId);
        expect(recovery).toMatchObject({ state: 'RECOVERY_REQUIRED' });

        const booked = await Promise.all([book(first), book(second)]);
        for (const result of booked) {
          expect(result).toMatchObject({ status: 'COMPLETED', notificationStatus: 'ACCEPTED_BY_PROVIDER' });
        }
        expect(await d.bookingGate(blocked.tenantId)).toEqual(recovery);
        expect(await d.bookingGate(first.tenantId)).toMatchObject({ state: 'IDLE' });
        expect(await d.bookingGate(second.tenantId)).toMatchObject({ state: 'IDLE' });
        expect(deliveries.sort((a, b) => a.recipient.localeCompare(b.recipient))).toEqual([
          { recipient: '+15005550001', senderProfileRef: 'sender-one' },
          { recipient: '+15005550002', senderProfileRef: 'sender-two' },
        ]);
        expect(await (await fetch(`${base}/__mock__/state`)).json())
          .toMatchObject({ createAttempts: 3, createdEventCount: 3 });
      } finally { server.close(); }
    });
  });

  it.each(['/__mock__/busy-unavailable', '/__mock__/busy-nested-error'])(
    'CALENDAR_UNAVAILABLE_BEFORE_CREATE on %s', async (failureRoute) => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        await fetch(`${base}${failureRoute}`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', unavailable: true }) });
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base));
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, content }, d.permit);
        expect(result).toMatchObject({ status: 'FAILED', resultCode: 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' });
        expect(await (await fetch(`${base}/__mock__/state`)).json()).toMatchObject({ createAttempts: 0, createdEventCount: 0 });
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

  it('sends one staff SMS after a confirmed BOOKING and replays the notification projection', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base),
          undefined, { sms: new HttpSmsPort(base), sleep: async () => {} });
        const input = { trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion },
          content: staffContent };
        const result = await dispatch.execute(input, d.permit);
        expect(result).toMatchObject({ status: 'COMPLETED', notificationStatus: 'ACCEPTED_BY_PROVIDER' });
        const bookingId = (result as { operationId: string }).operationId;

        const operations = await d.operations(t);
        const notification = operations.find((o) => o.kind === 'BOOKING_SMS');
        expect(notification).toMatchObject({ status: 'COMPLETED', result_code: 'ACCEPTED_BY_PROVIDER',
          parent_operation_id: bookingId, parent_kind: 'BOOKING', sms_alert_recorded: false });
        expect(await d.operation(bookingId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED' });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED',
          primary_operation_id: bookingId, primary_operation_kind: 'BOOKING' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
        expect(await d.alerts(t.tenantId)).toHaveLength(0);
        // Staff content never reaches PostgreSQL.
        expect(JSON.stringify(notification)).not.toContain('Anna');
        expect(JSON.stringify(await d.operation(bookingId))).not.toContain('Wymiana');

        expect(await dispatch.execute(input, d.permit)).toMatchObject({ status: 'OPERATION_REPLAY',
          operationKind: 'BOOKING', notificationStatus: 'ACCEPTED_BY_PROVIDER' });
        expect(await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number })
          .toMatchObject({ createdEventCount: 1 });
        expect(await d.operations(t)).toHaveLength(2);
      } finally { server.close(); }
    });
  });

  it('retries a transient SMS no-accept in memory then records NOT_SENT without losing the visit', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        let sends = 0; const delays: number[] = [];
        const flaky = { send: async () => { sends += 1; return { status: 'REJECTED_TRANSIENT_NO_ACCEPT' as const }; } };
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base),
          undefined, { sms: flaky, sleep: async (ms) => { delays.push(ms); } });
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion },
          content: staffContent }, d.permit);
        expect(result).toMatchObject({ status: 'COMPLETED', notificationStatus: 'NOT_SENT' });
        expect(sends).toBe(3);
        expect(delays).toEqual([1_000, 3_000]);
        const notification = (await d.operations(t)).find((o) => o.kind === 'BOOKING_SMS');
        expect(notification).toMatchObject({ status: 'FAILED', result_code: 'NOT_SENT', sms_alert_recorded: true });
        const alerts = (await d.alerts(t.tenantId)).filter((a) => a.category === 'SMS_FAILURE');
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toMatchObject({ code: 'SMS_NOT_SENT', requires_review: true });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
      } finally { server.close(); }
    });
  });

  it('does not blindly retry an unknown SMS outcome and keeps the visit booked', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        let sends = 0;
        const unknown = { send: async () => { sends += 1; return { status: 'UNKNOWN' as const }; } };
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base),
          undefined, { sms: unknown, sleep: async () => {} });
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion },
          content: staffContent }, d.permit);
        expect(result).toMatchObject({ status: 'COMPLETED', notificationStatus: 'UNKNOWN' });
        expect(sends).toBe(1);
        const notification = (await d.operations(t)).find((o) => o.kind === 'BOOKING_SMS');
        expect(notification).toMatchObject({ status: 'UNCERTAIN', sms_alert_recorded: true });
        const alerts = (await d.alerts(t.tenantId)).filter((a) => a.category === 'SMS_FAILURE');
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toMatchObject({ code: 'SMS_OUTCOME_UNKNOWN', requires_review: true });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
      } finally { server.close(); }
    });
  });

  it('marks an over-budget notification NOT_SENT without sending it', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        let sends = 0;
        const sms = { send: async () => { sends += 1; return { status: 'ACCEPTED' as const }; } };
        const dispatch = new DispatchBooking(d.claim, d.authorize, d.finalize, new HttpCalendarPort(base),
          undefined, { sms, sleep: async () => {} });
        const result = await dispatch.execute({ trusted: d.context(t),
          slot: { serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion },
          content: { ...staffContent, details: 'a'.repeat(1600) } }, d.permit);
        expect(result).toMatchObject({ status: 'COMPLETED', notificationStatus: 'NOT_SENT' });
        expect(sends).toBe(0);
        const notification = (await d.operations(t)).find((o) => o.kind === 'BOOKING_SMS');
        expect(notification).toMatchObject({ status: 'FAILED', result_code: 'NOT_SENT',
          dispatch_state: 'PREPARED', dispatch_attempt: 0 });
        expect((await d.alerts(t.tenantId)).filter((a) => a.category === 'SMS_FAILURE'))
          .toMatchObject([{ code: 'SMS_NOT_SENT', requires_review: true }]);
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
      } finally { server.close(); }
    });
  });
});
