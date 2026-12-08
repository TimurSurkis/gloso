import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { toolsRoutes } from '../../src/http/tools-routes.js';
import { PgCallContextResolver, localMockTransportVerifier } from '../../src/infrastructure/pg-call-context-resolver.js';
import { HmacSlotToken } from '../../src/infrastructure/slot-token.js';
import { HmacRelayToken } from '../../src/infrastructure/relay-token.js';
import { DispatchBooking } from '../../src/modules/bookings/application/dispatch-booking.js';
import { DispatchRelay } from '../../src/modules/relay/application/dispatch-relay.js';
import { AuthorizeOperation, ClaimOperation, FinalizeOperation } from '../../src/modules/calls/application/manage-operation.js';
import { PgCallOperationRepository } from '../../src/infrastructure/database/call-operation-repository.js';
import { scanPilotAlerts } from '../../src/infrastructure/database/pilot-alerts.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';
import type { CalendarPort } from '../../src/modules/bookings/domain/calendar-port.js';
import type { SmsPort } from '../../src/modules/relay/domain/sms-port.js';
import type { HolidayCalendar } from '../../src/modules/scheduling/domain/holiday-calendar.js';

const TOKEN = randomBytes(32).toString('hex');
const calendar: CalendarPort = {
  async readBusy() { return { status: 'AVAILABLE', busy: [] }; },
  async createEvent() { return { status: 'CREATED' }; },
  async inspectEvent() { return { status: 'MATCHED' }; },
};
const sms: SmsPort = { async send() { return { status: 'ACCEPTED' }; } };

interface Ctx { tenantId: string; callId: string }

async function startApp(deps: { pool: any; keys: any; codec: any; slotToken: HmacSlotToken; permitProvider: () => Promise<any>;
  calendar?: CalendarPort; holidays?: HolidayCalendar; sms?: SmsPort;
  notification?: import('../../src/modules/bookings/application/dispatch-booking.js').BookingNotificationOptions }):
  Promise<{ server: Server; base: string }> {
  const app = express();
  const usedCalendar = deps.calendar ?? calendar;
  // One repository instance, exactly like production: one pool listener.
  const operations = new PgCallOperationRepository(deps.pool, deps.keys, deps.codec);
  const claimOperation = new ClaimOperation(operations);
  const authorizeOperation = new AuthorizeOperation(operations);
  const finalizeOperation = new FinalizeOperation(operations);
  app.use(toolsRoutes({
    pool: deps.pool, resolver: new PgCallContextResolver(deps.pool, localMockTransportVerifier(TOKEN)),
    dispatchBooking: new DispatchBooking(claimOperation, authorizeOperation, finalizeOperation, usedCalendar,
      undefined, deps.notification),
    dispatchRelay: new DispatchRelay(claimOperation, authorizeOperation, finalizeOperation, deps.sms ?? sms),
    slotToken: deps.slotToken, relayToken: new HmacRelayToken(deps.keys),
    calendar: usedCalendar,
    holidays: deps.holidays ?? { holiday: () => ({ status: 'KNOWN', isHoliday: false, datasetVersion: 'test' }) },
    permitProvider: deps.permitProvider, isReady: () => true, reportInternalError: () => {},
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function call(base: string, path: string, ctx: Ctx, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`,
      'x-test-call-id': ctx.callId, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}

const REQ_COMMON = { client_name: 'Jan Kowalski', contact_phone: '+48500111222', vehicle: { make: 'Fiat', model: 'Panda' }, problem_description: 'szarpanie' };

const ALL_DAY_SCHEDULE = { schema_version: 1, weekly: {
  '1': [{ start: '00:00', end: '24:00' }], '2': [{ start: '00:00', end: '24:00' }],
  '3': [{ start: '00:00', end: '24:00' }], '4': [{ start: '00:00', end: '24:00' }],
  '5': [{ start: '00:00', end: '24:00' }], '6': [{ start: '00:00', end: '24:00' }],
  '7': [{ start: '00:00', end: '24:00' }],
}, exceptions: [] };

describe('HTTP Tools (Option A): trusted context + INCOMPLETE_REQUEST, isolated PostgreSQL', () => {
  it('rejects unauthenticated, never trusts JSON identity', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant();
      const slotToken = new HmacSlotToken(d.keys);
      const permitProvider = async () => ({ keyId: 'current', consume() {} });
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec, slotToken, permitProvider });
      try {
        // no auth
        const noAuth = await fetch(`${base}/tools/context`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(noAuth.status).toBe(401);
        // JSON identity is ignored; trusted ctx comes from transport binding
        const forged = await call(base, '/tools/context', t, { tenant_id: 'x', call_id: 'y', agent_id: 'z' });
        expect(forged.status).toBe(400); // body must be exactly {}
        // wrong test-call-id => not bound
        const wrong = await call(base, '/tools/context', { tenantId: t.tenantId, callId: crypto.randomUUID() }, {});
        expect(wrong.status).toBe(410);
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('/tools/context returns allowed ToolContext, no PII/ids secrets', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant();
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken: new HmacSlotToken(d.keys), permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      try {
        const res = await call(base, '/tools/context', t, {});
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ mode: 'CALENDAR', timezone: 'Europe/Warsaw', handling_state: 'OPEN',
          new_booking_allowed: true, relay_token: null });
        expect(res.body.services[0]).toMatchObject({ name: 'Fixture service', duration_minutes: 60, enabled: true });
        const s = JSON.stringify(res.body);
        expect(s).not.toContain('+15005550099'); expect(s).not.toContain(t.callId); expect(s).not.toContain(t.tenantId);
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('INCOMPLETE_REQUEST: all missing, ordered, no external action, no operation intent, no audit ERROR', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant();
      const relayTenant = await d.makeTenant({ mode: 'RELAY' });
      let permitRequests = 0;
      let calendarRequests = 0;
      let smsRequests = 0;
      const slotToken = new HmacSlotToken(d.keys);
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken, permitProvider: async () => { permitRequests += 1; return d.permit; },
        calendar: {
          async readBusy() { calendarRequests += 1; return { status: 'AVAILABLE', busy: [] }; },
          async createEvent() { calendarRequests += 1; return { status: 'CREATED' }; },
          async inspectEvent() { calendarRequests += 1; return { status: 'MATCHED' }; },
        },
        sms: { async send() { smsRequests += 1; return { status: 'ACCEPTED' }; } } });
      try {
        const before = (await d.client.query('SELECT count(*)::int n FROM operations')).rows[0].n;
        const res = await call(base, '/tools/bookings', t, { client_name: '   ', vehicle: null });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INCOMPLETE_REQUEST');
        expect(res.body.missing_fields).toEqual(['client_name', 'contact_phone', 'vehicle.make', 'vehicle.model', 'problem_description', 'slot_id']);
        expect(JSON.stringify(res.body)).not.toContain('Jan');
        // no external effect, no operation intent, no gate claim, session stays OPEN
        expect((await d.client.query('SELECT count(*)::int n FROM operations')).rows[0].n).toBe(before);
        expect(await d.session(t)).toMatchObject({ handling_state: 'OPEN' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
        // relay missing preferred_time not replaced by ANY; intent not in missing list
        const relay = await call(base, '/tools/relay', relayTenant, { ...REQ_COMMON, contact_phone: null });
        expect(relay.body.missing_fields).toEqual(['contact_phone', 'preferred_time']);
        expect(await d.operations(relayTenant)).toEqual([]);
        expect(await d.session(relayTenant)).toMatchObject({ handling_state: 'OPEN' });
        expect((await d.audit(relayTenant.tenantId))?.payload.outcome).toBeNull();
        expect((await d.audit(t.tenantId))?.payload.outcome).toBeNull();
        expect([permitRequests, calendarRequests, smsRequests]).toEqual([0, 0, 0]);

        const slot = slotToken.issue({ tenantId: t.tenantId, callId: t.callId, serviceId: t.serviceId,
          startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());
        expect((await call(base, '/tools/bookings', t, { ...REQ_COMMON, slot_id: slot })).body)
          .toMatchObject({ status: 'BOOKED' });
        expect((await call(base, '/tools/relay', relayTenant, { ...REQ_COMMON,
          preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST' })).body)
          .toMatchObject({ status: 'RELAY_ACCEPTED_BY_PROVIDER' });
        expect([permitRequests, calendarRequests, smsRequests]).toEqual([2, 2, 1]);
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('bookings: signed slot + complete request => BOOKED; invalid slot signature => 403; identity fields rejected', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant();
      const slotToken = new HmacSlotToken(d.keys);
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken, permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      try {
        const slot = slotToken.issue({ tenantId: t.tenantId, callId: t.callId, serviceId: t.serviceId,
          startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());
        const ok = await call(base, '/tools/bookings', t, { ...REQ_COMMON, slot_id: slot });
        expect(ok.status).toBe(200); expect(ok.body.status).toBe('BOOKED');
        expect(ok.body.notification_status).toBe('PENDING');
        // one primary op; second identical => OPERATION_REPLAY (no new insert)
        const replay = await call(base, '/tools/bookings', t, { ...REQ_COMMON, slot_id: slot });
        expect(replay.body.status).toBe('OPERATION_REPLAY');
        expect((await d.client.query('SELECT count(*)::int n FROM operations WHERE kind=\'BOOKING\'')).rows[0].n).toBe(1);
        // tampered slot => 403 FORBIDDEN
        const tampered = await call(base, '/tools/bookings', t, { ...REQ_COMMON, slot_id: slot + 'x' });
        expect(tampered.status).toBe(403);
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('bookings: BOOKED and its replay carry the real accepted notification status', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant();
      const slotToken = new HmacSlotToken(d.keys);
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken, permitProvider: async () => ({ keyId: 'current', consume() {} }),
        notification: { sms } });
      try {
        const slot = slotToken.issue({ tenantId: t.tenantId, callId: t.callId, serviceId: t.serviceId,
          startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());
        const ok = await call(base, '/tools/bookings', t, { ...REQ_COMMON, slot_id: slot });
        expect(ok.body).toMatchObject({ status: 'BOOKED', notification_status: 'ACCEPTED_BY_PROVIDER' });
        const replay = await call(base, '/tools/bookings', t, { ...REQ_COMMON, slot_id: slot });
        expect(replay.body).toMatchObject({ status: 'OPERATION_REPLAY', operation_kind: 'BOOKING',
          notification_status: 'ACCEPTED_BY_PROVIDER' });
        expect((await d.client.query("SELECT count(*)::int n FROM operations WHERE kind='BOOKING_SMS'")).rows[0].n).toBe(1);
        expect(JSON.stringify(ok.body)).not.toContain('Jan');
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('relay: canonical reason, no Calendar, no visit change; PII not echoed', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant({ mode: 'RELAY' });
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken: new HmacSlotToken(d.keys), permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      try {
        const res = await call(base, '/tools/relay', t, { ...REQ_COMMON, preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'RELAY_ACCEPTED_BY_PROVIDER', reason: 'WORKSHOP_RELAY_MODE', visit_confirmed: false });
        expect(JSON.stringify(res.body)).not.toContain('Jan Kowalski');
        // one primary op per call: changed intent/args do NOT start a new send; replay only
        const r2 = await call(base, '/tools/relay', t, { ...REQ_COMMON, preferred_time: { kind: 'ANY' }, intent: 'RESCHEDULE_REQUEST' });
        expect(r2.body.status).toBe('OPERATION_REPLAY'); expect(r2.body.result_scope).toBe('ORIGINAL_OPERATION');
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('rejects a fully rendered over-budget Relay before intent, then accepts corrected Unicode and replays the original result', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant({ mode: 'RELAY' });
      const sent: string[] = [];
      let permits = 0;
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken: new HmacSlotToken(d.keys), permitProvider: async () => { permits += 1; return d.permit; },
        sms: { async send({ body }) { sent.push(body); return { status: 'ACCEPTED' }; } } });
      try {
        const request = { ...REQ_COMMON, client_name: 'Łucja Żak', intent: 'NEW_REQUEST',
          preferred_time: { kind: 'REQUEST', text: 'Środa po południu' } };
        // Valid per-field (800 code points), but the body with headers exceeds 1600 UTF-16 units.
        const oversized = { ...request, problem_description: '😀'.repeat(800) };
        expect(await call(base, '/tools/relay', tenant, oversized)).toEqual({
          status: 400, body: { code: 'INVALID_REQUEST', invalid_fields: [{ field: '$', code: 'MESSAGE_TOO_LONG' }] },
        });
        expect(permits).toBe(0);
        expect(sent).toHaveLength(0);
        expect(await d.operations(tenant)).toEqual([]);
        expect(await d.session(tenant)).toMatchObject({ handling_state: 'OPEN' });
        expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE' });
        expect((await d.audit(tenant.tenantId))?.payload.outcome).toBeNull();
        expect((await call(base, '/tools/relay', tenant, { ...request, problem_description: 'Stuk przy skręcie 🚗' })).body)
          .toMatchObject({ status: 'RELAY_ACCEPTED_BY_PROVIDER' });
        expect(sent).toHaveLength(1);
        expect(sent[0]).toBe([
          'Gloso: nowe zgłoszenie', 'Wizyta niepotwierdzona.', 'Warsztat obsługuje zgłoszenia ręcznie.', '',
          'Klient: Łucja Żak', `Kontakt: ${REQ_COMMON.contact_phone}`, 'Pojazd: Fiat Panda',
          'Problem: Stuk przy skręcie 🚗', 'Preferowany termin: Środa po południu',
        ].join('\n'));
        expect((await call(base, '/tools/relay', tenant, oversized)).body)
          .toMatchObject({ status: 'OPERATION_REPLAY', result_scope: 'ORIGINAL_OPERATION' });
        expect(permits).toBe(1);
        expect(sent).toHaveLength(1);
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('relays NO_SLOTS, recovery, reschedule and cancel without Calendar writes or visit confirmation', async () => {
    await withOperationFixture(async (d) => {
      const sent: string[] = [];
      let reads = 0;
      let writes = 0;
      let inspections = 0;
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken: new HmacSlotToken(d.keys), permitProvider: async () => d.permit,
        sms: { async send({ body }) { sent.push(body); return { status: 'ACCEPTED' }; } },
        calendar: {
          async readBusy() { reads += 1; return { status: 'AVAILABLE', busy: [] }; },
          async createEvent() { writes += 1; return { status: 'CREATED' }; },
          async inspectEvent() { inspections += 1; return { status: 'MATCHED' }; },
        } });
      try {
        const closed = await d.makeTenant({ closeOnPublicHolidays: false });
        const range = { range_start: new Date(Date.now() + 2 * 3_600_000).toISOString(),
          range_end: new Date(Date.now() + 8 * 3_600_000).toISOString() };
        const result = await call(base, '/tools/availability', closed, { service_id: closed.serviceId, ...range });
        expect(result).toEqual({ status: 200, body: { status: 'NO_SLOTS', relay_token: expect.any(String) } });
        const request = { ...REQ_COMMON, preferred_time: { kind: 'ANY' } };
        const scenarios = [
          { tenant: closed, intent: 'NEW_REQUEST', token: { relay_token: result.body.relay_token }, reason: 'NO_SLOTS' },
          { tenant: await d.makeTenant({ bookingGate: 'RECOVERY_REQUIRED' }), intent: 'NEW_REQUEST',
            token: {}, reason: 'CALENDAR_RECOVERY_REQUIRED' },
          { tenant: await d.makeTenant(), intent: 'RESCHEDULE_REQUEST', token: {}, reason: 'RESCHEDULE_REQUEST' },
          { tenant: await d.makeTenant(), intent: 'CANCEL_REQUEST', token: {}, reason: 'CANCEL_REQUEST' },
        ];
        for (const { tenant, intent, token, reason } of scenarios) {
          expect((await call(base, '/tools/relay', tenant, { ...request, intent, ...token })).body).toEqual({
            status: 'RELAY_ACCEPTED_BY_PROVIDER', reason, visit_confirmed: false,
          });
          expect(sent.at(-1)).toContain('Wizyta niepotwierdzona.');
          expect(sent.at(-1)).toContain('Preferowany termin: dowolny');
        }
        expect(sent).toHaveLength(4);
        expect(sent[0]).toContain('Brak pasujących wolnych terminów.');
        expect(sent[1]).toContain('Kalendarz wymaga ręcznego sprawdzenia.');
        expect(sent[2]).toContain('Gloso: prośba o zmianę terminu\nWizyta niepotwierdzona.\nWizyty nie przełożono. Nie użyto kodu SMS.');
        expect(sent[3]).toContain('Gloso: prośba o odwołanie wizyty\nWizyta niepotwierdzona.\nWizyty nie odwołano. Nie użyto kodu SMS.');
        expect([reads, writes, inspections]).toEqual([1, 0, 0]);
        expect(await d.bookingGate(scenarios[1]!.tenant.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED' });
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('availability: real slots + slot booking; UNKNOWN_SERVICE proof; replay before stale proof', async () => {
    await withOperationFixture(async (d) => {
      const slotToken = new HmacSlotToken(d.keys);
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken, permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      try {
        const t1 = await d.makeTenant({ schedule: ALL_DAY_SCHEDULE, closeOnPublicHolidays: false });
        const rangeStart = new Date(Date.now() + 2 * 3_600_000);
        const rangeEnd = new Date(Date.now() + 8 * 3_600_000);
        const range = { range_start: rangeStart.toISOString(), range_end: rangeEnd.toISOString() };

        const avail = await call(base, '/tools/availability', t1, { service_id: t1.serviceId, ...range });
        expect(avail.status).toBe(200);
        expect(avail.body).toMatchObject({ status: 'SLOTS_AVAILABLE', truncated: true });
        expect(avail.body.slots).toHaveLength(5);
        expect(typeof avail.body.next_range_start).toBe('string');
        const first = avail.body.slots[0];
        expect(first.start_at.endsWith('Z')).toBe(true);
        expect(first.end_at.endsWith('Z')).toBe(true);
        expect(first.slot_id.split('.')).toHaveLength(3);
        expect(JSON.stringify(avail.body)).not.toContain(t1.callId);

        const booked = await call(base, '/tools/bookings', t1, { ...REQ_COMMON, slot_id: first.slot_id });
        expect(booked.body.status).toBe('BOOKED');
        const after = await call(base, '/tools/availability', t1, { service_id: t1.serviceId, ...range });
        expect(after.body.status).toBe('CALL_ALREADY_HANDLED');

        const t2 = await d.makeTenant({ schedule: ALL_DAY_SCHEDULE, closeOnPublicHolidays: false });
        const unknown = await call(base, '/tools/availability', t2, { service_id: null, ...range });
        expect(unknown.body).toMatchObject({ status: 'RELAY_REQUIRED', reason: 'UNKNOWN_SERVICE' });
        expect(typeof unknown.body.relay_token).toBe('string');

        const noProof = await call(base, '/tools/relay', t2,
          { ...REQ_COMMON, preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST' });
        expect(noProof.status).toBe(409);
        expect(noProof.body.code).toBe('RELAY_CONTEXT_REQUIRED');

        const relay = await call(base, '/tools/relay', t2, { ...REQ_COMMON, preferred_time: { kind: 'ANY' },
          intent: 'NEW_REQUEST', relay_token: unknown.body.relay_token });
        expect(relay.body).toMatchObject({ status: 'RELAY_ACCEPTED_BY_PROVIDER',
          reason: 'UNKNOWN_SERVICE', visit_confirmed: false });

        // A stale proof still finds the original operation before freshness.
        const stale = new HmacRelayToken(d.keys).issue({ tenantId: t2.tenantId, callId: t2.callId,
          configVersion: t2.configVersion, reason: 'UNKNOWN_SERVICE' }, new Date(Date.now() - 10 * 60_000));
        const replay = await call(base, '/tools/relay', t2, { ...REQ_COMMON, preferred_time: { kind: 'ANY' },
          intent: 'NEW_REQUEST', relay_token: stale });
        expect(replay.body.status).toBe('OPERATION_REPLAY');
        const replayNoToken = await call(base, '/tools/relay', t2,
          { ...REQ_COMMON, preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST' });
        expect(replayNoToken.body.status).toBe('OPERATION_REPLAY');
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('books a configured 95-minute package after the pilot end date and preserves it when the pilot expires', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant({ schedule: ALL_DAY_SCHEDULE, closeOnPublicHolidays: false, serviceDuration: 95 });
      await d.client.query(`UPDATE services SET name='Fixture service package' WHERE id=$1`, [tenant.serviceId]);
      const pilotEnd = new Date(Date.now() + 3_600_000);
      await d.client.query('UPDATE pilot_usage SET ends_at=$1 WHERE tenant_id=$2', [pilotEnd, tenant.tenantId]);
      const events: Parameters<CalendarPort['createEvent']>[0][] = [];
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken: new HmacSlotToken(d.keys), permitProvider: async () => d.permit,
        calendar: { ...calendar, async createEvent(event) { events.push(event); return { status: 'CREATED' }; } } });
      try {
        const availability = await call(base, '/tools/availability', tenant, { service_id: tenant.serviceId,
          range_start: new Date(pilotEnd.getTime() + 3_600_000).toISOString(),
          range_end: new Date(pilotEnd.getTime() + 9 * 3_600_000).toISOString() });
        expect(availability.body).toMatchObject({ status: 'SLOTS_AVAILABLE' });
        const slot = availability.body.slots[0];
        expect(Date.parse(slot.start_at)).toBeGreaterThan(pilotEnd.getTime());
        expect(Date.parse(slot.end_at) - Date.parse(slot.start_at)).toBe(95 * 60_000);
        const request = { ...REQ_COMMON, slot_id: slot.slot_id };
        expect((await call(base, '/tools/bookings', tenant, request)).body).toMatchObject({ status: 'BOOKED' });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ startAt: new Date(slot.start_at), endAt: new Date(slot.end_at) });

        await d.client.query(`UPDATE pilot_usage SET ends_at=clock_timestamp()-interval '1 second'
          WHERE tenant_id=$1`, [tenant.tenantId]);
        await scanPilotAlerts(d.pool);
        expect(await d.alerts(tenant.tenantId)).toMatchObject([{ category: 'PILOT_EXPIRED' }]);
        expect((await call(base, '/tools/bookings', tenant, request)).body)
          .toMatchObject({ status: 'OPERATION_REPLAY', operation_status: 'COMPLETED', result_code: 'BOOKED' });
        expect(events).toHaveLength(1);
        expect((await d.audit(tenant.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
      } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    });
  });

  it('availability: RELAY/recovery reasons, 404, OUT_OF_RANGE, CALENDAR_UNAVAILABLE proof', async () => {
    await withOperationFixture(async (d) => {
      const slotToken = new HmacSlotToken(d.keys);
      const unavailableCalendar: CalendarPort = {
        async readBusy() { return { status: 'UNAVAILABLE' }; },
        async createEvent() { return { status: 'UNKNOWN' }; },
        async inspectEvent() { return { status: 'UNAVAILABLE' }; },
      };
      const normal = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken, permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      const unavailable = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken, calendar: unavailableCalendar, permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      try {
        const rangeStart = new Date(Date.now() + 2 * 3_600_000);
        const rangeEnd = new Date(Date.now() + 8 * 3_600_000);
        const range = { range_start: rangeStart.toISOString(), range_end: rangeEnd.toISOString() };

        const relayMode = await d.makeTenant({ mode: 'RELAY' });
        const r1 = await call(normal.base, '/tools/availability', relayMode, { service_id: null, ...range });
        expect(r1.body).toMatchObject({ status: 'RELAY_REQUIRED', reason: 'WORKSHOP_RELAY_MODE', relay_token: null });

        const recovery = await d.makeTenant({ bookingGate: 'RECOVERY_REQUIRED' });
        const r2 = await call(normal.base, '/tools/availability', recovery, { service_id: null, ...range });
        expect(r2.body).toMatchObject({ status: 'RELAY_REQUIRED', reason: 'CALENDAR_RECOVERY_REQUIRED', relay_token: null });

        const calendarTenant = await d.makeTenant({ schedule: ALL_DAY_SCHEDULE, closeOnPublicHolidays: false });
        const foreign = await call(normal.base, '/tools/availability', calendarTenant,
          { service_id: crypto.randomUUID(), ...range });
        expect(foreign.status).toBe(404);
        expect(foreign.body.code).toBe('SERVICE_NOT_FOUND');

        const past = await call(normal.base, '/tools/availability', calendarTenant, { service_id: calendarTenant.serviceId,
          range_start: new Date(Date.now() - 10 * 86_400_000).toISOString(),
          range_end: new Date(Date.now() - 9 * 86_400_000).toISOString() });
        expect(past.status).toBe(400);
        expect(past.body.invalid_fields[0].code).toBe('OUT_OF_RANGE');

        const unavailableTenant = await d.makeTenant({ schedule: ALL_DAY_SCHEDULE, closeOnPublicHolidays: false });
        const r3 = await call(unavailable.base, '/tools/availability', unavailableTenant,
          { service_id: unavailableTenant.serviceId, ...range });
        expect(r3.body).toMatchObject({ status: 'RELAY_REQUIRED', reason: 'CALENDAR_UNAVAILABLE' });
        expect(typeof r3.body.relay_token).toBe('string');
        const relay = await call(unavailable.base, '/tools/relay', unavailableTenant, { ...REQ_COMMON,
          preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST', relay_token: r3.body.relay_token });
        expect(relay.body).toMatchObject({ status: 'RELAY_ACCEPTED_BY_PROVIDER', reason: 'CALENDAR_UNAVAILABLE' });

        // Empty enabled catalogue in CALENDAR: Context carries UNKNOWN_SERVICE proof.
        const empty = await d.makeTenant({ serviceEnabled: false });
        const ctx = await call(normal.base, '/tools/context', empty, {});
        expect(typeof ctx.body.relay_token).toBe('string');
      } finally {
        await new Promise<void>((r) => normal.server.close(() => r()));
        await new Promise<void>((r) => unavailable.server.close(() => r()));
      }
    });
  });

  it('expired slot token: lookup finds the original booking; no second insert', async () => {
    await withOperationFixture(async (d) => {
      const slotToken = new HmacSlotToken(d.keys);
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken, permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      try {
        const tenant = await d.makeTenant({ schedule: ALL_DAY_SCHEDULE, closeOnPublicHolidays: false });
        const rangeStart = new Date(Date.now() + 2 * 3_600_000);
        const rangeEnd = new Date(Date.now() + 8 * 3_600_000);
        const avail = await call(base, '/tools/availability', tenant, { service_id: tenant.serviceId,
          range_start: rangeStart.toISOString(), range_end: rangeEnd.toISOString() });
        expect(avail.body.status).toBe('SLOTS_AVAILABLE');
        const slot = avail.body.slots[0];
        const claims = { tenantId: tenant.tenantId, callId: tenant.callId, serviceId: tenant.serviceId,
          startAt: new Date(slot.start_at), endAt: new Date(slot.end_at), configVersion: tenant.configVersion };
        const expired = slotToken.issue(claims, new Date(Date.now() - 20 * 60_000));
        // No operation yet: an authentic but expired slot is STALE_SLOT, never a new insert.
        const stale = await call(base, '/tools/bookings', tenant, { ...REQ_COMMON, slot_id: expired });
        expect(stale.body.status).toBe('STALE_SLOT');
        const booked = await call(base, '/tools/bookings', tenant, { ...REQ_COMMON, slot_id: slot.slot_id });
        expect(booked.body.status).toBe('BOOKED');
        // Replay is searched before freshness: the expired proof returns the original operation.
        const replay = await call(base, '/tools/bookings', tenant, { ...REQ_COMMON, slot_id: expired });
        expect(replay.body.status).toBe('OPERATION_REPLAY');
        expect(replay.body.operation_kind).toBe('BOOKING');
        const rows = await d.client.query("SELECT count(*)::int n FROM operations WHERE kind='BOOKING' AND tenant_id=$1",
          [tenant.tenantId]);
        expect(rows.rows[0].n).toBe(1);
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });

  it('relay proof: signature/ownership before replay lookup; freshness after', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken: new HmacSlotToken(d.keys), permitProvider: async () => ({ keyId: 'current', consume() {} }) });
      try {
        const tenant = await d.makeTenant();
        const other = await d.makeTenant();
        const rangeStart = new Date(Date.now() + 2 * 3_600_000);
        const rangeEnd = new Date(Date.now() + 8 * 3_600_000);
        const range = { range_start: rangeStart.toISOString(), range_end: rangeEnd.toISOString() };
        const avail = await call(base, '/tools/availability', tenant, { service_id: null, ...range });
        expect(avail.body).toMatchObject({ status: 'RELAY_REQUIRED', reason: 'UNKNOWN_SERVICE' });
        const token: string = avail.body.relay_token;
        const relayToken = new HmacRelayToken(d.keys);
        const flip = (value: string): string => `${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}`;

        const body = { ...REQ_COMMON, preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST' };
        // tampered and foreign proofs are 403 even before any operation exists.
        const tampered = await call(base, '/tools/relay', tenant, { ...body, relay_token: flip(token) });
        expect(tampered.status).toBe(403);
        expect(tampered.body.code).toBe('FORBIDDEN');
        const foreignToken = relayToken.issue({ tenantId: other.tenantId, callId: other.callId,
          configVersion: other.configVersion, reason: 'UNKNOWN_SERVICE' }, new Date());
        const foreign = await call(base, '/tools/relay', tenant, { ...body, relay_token: foreignToken });
        expect(foreign.status).toBe(403);
        // valid signature but stale/config-changed freshness is 409, not a new reason.
        const stale = relayToken.issue({ tenantId: tenant.tenantId, callId: tenant.callId,
          configVersion: tenant.configVersion, reason: 'UNKNOWN_SERVICE' }, new Date(Date.now() - 10 * 60_000));
        const expired = await call(base, '/tools/relay', tenant, { ...body, relay_token: stale });
        expect(expired.status).toBe(409);
        expect(expired.body.code).toBe('RELAY_CONTEXT_REQUIRED');
        const changed = relayToken.issue({ tenantId: tenant.tenantId, callId: tenant.callId,
          configVersion: (BigInt(tenant.configVersion) + 1n).toString(), reason: 'UNKNOWN_SERVICE' }, new Date());
        const changedResult = await call(base, '/tools/relay', tenant, { ...body, relay_token: changed });
        expect(changedResult.status).toBe(409);
        expect(changedResult.body.code).toBe('RELAY_CONTEXT_REQUIRED');

        const accepted = await call(base, '/tools/relay', tenant, { ...body, relay_token: token });
        expect(accepted.body.status).toBe('RELAY_ACCEPTED_BY_PROVIDER');
        // Once an operation exists, a tampered proof is still 403, while a stale
        // but authentic proof returns the original operation (lookup before freshness).
        const tamperedReplay = await call(base, '/tools/relay', tenant, { ...body, relay_token: flip(token) });
        expect(tamperedReplay.status).toBe(403);
        const staleReplay = await call(base, '/tools/relay', tenant, { ...body, relay_token: stale });
        expect(staleReplay.body.status).toBe('OPERATION_REPLAY');
      } finally { await new Promise<void>((r) => server.close(() => r())); }
    });
  });
});
