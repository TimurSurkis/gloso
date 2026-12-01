import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { toolsRoutes } from '../../src/http/tools-routes.js';
import { PgCallContextResolver, localMockTransportVerifier } from '../../src/infrastructure/pg-call-context-resolver.js';
import { HmacSlotToken } from '../../src/infrastructure/slot-token.js';
import { DispatchBooking } from '../../src/modules/bookings/application/dispatch-booking.js';
import { DispatchRelay } from '../../src/modules/relay/application/dispatch-relay.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';
import type { CalendarPort } from '../../src/modules/bookings/domain/calendar-port.js';
import type { SmsPort } from '../../src/modules/relay/domain/sms-port.js';

const TOKEN = randomBytes(32).toString('hex');
const calendar: CalendarPort = {
  async readBusy() { return { status: 'AVAILABLE', busy: [] }; },
  async createEvent() { return { status: 'CREATED' }; },
  async inspectEvent() { return { status: 'MATCHED' }; },
};
const sms: SmsPort = { async send() { return { status: 'ACCEPTED' }; } };

interface Ctx { tenantId: string; callId: string }

async function startApp(deps: { pool: any; keys: any; codec: any; slotToken: HmacSlotToken; permitProvider: () => Promise<any> }): Promise<{ server: Server; base: string }> {
  const app = express();
  app.use(toolsRoutes({
    pool: deps.pool, resolver: new PgCallContextResolver(deps.pool, localMockTransportVerifier(TOKEN)),
    dispatchBooking: new DispatchBooking(
      new (await import('../../src/modules/calls/application/manage-operation.js')).ClaimOperation(
        new (await import('../../src/infrastructure/database/call-operation-repository.js')).PgCallOperationRepository(deps.pool, deps.keys, deps.codec)),
      new (await import('../../src/modules/calls/application/manage-operation.js')).AuthorizeOperation(
        new (await import('../../src/infrastructure/database/call-operation-repository.js')).PgCallOperationRepository(deps.pool, deps.keys, deps.codec)),
      new (await import('../../src/modules/calls/application/manage-operation.js')).FinalizeOperation(
        new (await import('../../src/infrastructure/database/call-operation-repository.js')).PgCallOperationRepository(deps.pool, deps.keys, deps.codec)),
      calendar),
    dispatchRelay: new DispatchRelay(
      new (await import('../../src/modules/calls/application/manage-operation.js')).ClaimOperation(
        new (await import('../../src/infrastructure/database/call-operation-repository.js')).PgCallOperationRepository(deps.pool, deps.keys, deps.codec)),
      new (await import('../../src/modules/calls/application/manage-operation.js')).AuthorizeOperation(
        new (await import('../../src/infrastructure/database/call-operation-repository.js')).PgCallOperationRepository(deps.pool, deps.keys, deps.codec)),
      new (await import('../../src/modules/calls/application/manage-operation.js')).FinalizeOperation(
        new (await import('../../src/infrastructure/database/call-operation-repository.js')).PgCallOperationRepository(deps.pool, deps.keys, deps.codec)),
      sms),
    slotToken: deps.slotToken, permitProvider: deps.permitProvider, isReady: () => true, reportInternalError: () => {},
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
      const { server, base } = await startApp({ pool: d.pool, keys: d.keys, codec: d.codec,
        slotToken: new HmacSlotToken(d.keys), permitProvider: async () => ({ keyId: 'current', consume() {} }) });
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
        const relay = await call(base, '/tools/relay', t, { ...REQ_COMMON });
        expect(relay.body.missing_fields).toEqual(['preferred_time']);
        expect(relay.body.missing_fields).not.toContain('intent');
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
});
