import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { HmacSlotToken } from '../../src/infrastructure/slot-token.js';
import { GoogleCalendarPort } from '../../src/infrastructure/google-calendar-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import type { CalendarCreateRequest } from '../../src/modules/bookings/domain/calendar-port.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';
import { adminHttpProcess } from '../helpers/admin-http-process.js';

/**
 * A-17/A-18/A-19/A-23 across REAL processes: two independent local backends share
 * one isolated PostgreSQL and one external stateful mock provider. The mock
 * lives outside both backend processes, so restarting a backend neither resets
 * provider state nor aborts an accepted create. The separate opt-in Google
 * test below uses a loopback bridge and the dedicated live test calendar.
 */

const TOOLS_TOKEN = randomBytes(32).toString('hex');
const REQ = { client_name: 'Jan Kowalski', contact_phone: '+48500111222',
  vehicle: { make: 'Fiat', model: 'Panda' }, problem_description: 'szarpanie' };

interface ProviderState { createdEventCount: number; createAttempts: number; holding: boolean }
interface Backend { url: string; headers: Record<string, string>;
  ready(): Promise<void>; stop(signal?: 'SIGTERM' | 'SIGKILL'): Promise<number | null>; assertSafeLogs(): void }

async function startProvider(): Promise<{ server: Server; base: string }> {
  const server = createMockProviderServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function mock(base: string, path: string, body: unknown = {}): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return await response.json() as Record<string, unknown>;
}

async function state(base: string): Promise<ProviderState> {
  return await (await fetch(`${base}/__mock__/state`)).json() as ProviderState;
}

async function startBackend(d: { fixture: Parameters<typeof adminHttpProcess>[0];
  config: Parameters<typeof adminHttpProcess>[1] }, base: string): Promise<Backend> {
  const app = await adminHttpProcess(d.fixture, d.config,
    { MOCK_PROVIDER_URL: base, TOOLS_MOCK_TOKEN: TOOLS_TOKEN });
  await app.ready();
  return app;
}

async function submit(app: Backend, context: { callId: string }, route: 'bookings' | 'relay',
  body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${app.url}/tools/${route}`, { method: 'POST', headers: {
    'content-type': 'application/json', authorization: `Bearer ${TOOLS_TOKEN}`,
    'x-test-call-id': context.callId },
  body: JSON.stringify({ ...REQ, ...body }) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function book(app: Backend, context: { callId: string }, slotId: string) {
  return submit(app, context, 'bookings', { slot_id: slotId });
}

async function adminPost(app: Backend, tenantId: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${app.url}/admin/tenants/${tenantId}${path}`, { method: 'POST',
    headers: app.headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`TIMEOUT_${label}`);
}

const googleKeyFile = process.env['GLOSO_LIVE_TEST_GOOGLE_KEY_FILE'];
const googleTestCalendar = process.env['GLOSO_LIVE_TEST_GOOGLE_CALENDAR'];

describe.runIf(googleKeyFile !== undefined || googleTestCalendar !== undefined)('Live Google Calendar after backend restart', () => {
  it('resolves the original event at startup after the first process lost confirmation', async () => {
    if (!googleKeyFile || !googleTestCalendar) throw new Error('Provide both Google live-test settings for a dedicated test calendar');
    let account: { client_email: string; private_key: string };
    try { account = JSON.parse(await readFile(googleKeyFile, 'utf8')) as typeof account; }
    catch { throw new Error('Cannot read the Google live-test service account'); }

    await withOperationFixture(async (d) => {
      const target = { calendarRef: googleTestCalendar, profileRef: 'mock' };
      const google = new GoogleCalendarPort(new Map([[target.profileRef, account]]));
      const app = express();
      app.use(express.json());
      let inserts = 0;
      let created = false;
      let inspectEnabled = false;
      let matchedReads = 0;

      // The loopback bridge keeps the live adapter and test controls outside
      // the child processes. It can only act on the configured test calendar.
      app.post('/calendar/busy', async (req, res) => {
        const busy = await google.readBusy(target, new Date(req.body.rangeStart), new Date(req.body.rangeEnd));
        res.json(busy.status === 'AVAILABLE' ? { status: 'AVAILABLE', busy: busy.busy.map(({ startAt, endAt }) =>
          ({ startAt: +startAt, endAt: +endAt })) } : busy);
      });
      app.post('/calendar/events', async (req, res) => {
        inserts += 1;
        if (inserts !== 1) { res.sendStatus(503); return; }
        const { eventId, glosoProtocol, glosoOperation, startAt, endAt, content } = req.body as
          Omit<CalendarCreateRequest, 'target' | 'marker' | 'startAt' | 'endAt'> & {
            glosoProtocol: CalendarCreateRequest['marker']['glosoProtocol']; glosoOperation: string; startAt: number; endAt: number;
          };
        created = (await google.createEvent({ target, eventId, content, startAt: new Date(startAt), endAt: new Date(endAt),
          marker: { glosoProtocol, glosoOperation } })).status === 'CREATED';
        res.sendStatus(503);
      });
      app.post('/calendar/inspect', async (req, res) => {
        if (!inspectEnabled) { res.sendStatus(503); return; }
        const { eventId, glosoProtocol, glosoOperation } = req.body;
        const result = await google.inspectEvent(target, eventId, { glosoProtocol, glosoOperation });
        if (result.status === 'MATCHED') matchedReads += 1;
        res.json(result);
      });
      const server = await new Promise<Server>((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      let first: Backend | undefined; let restarted: Backend | undefined;
      try {
        const tenant = await d.makeTenant();
        await d.client.query('UPDATE tenant_config SET calendar_ref=$1 WHERE tenant_id=$2', [googleTestCalendar, tenant.tenantId]);
        const hour = 3_600_000;
        const busy = await google.readBusy(target, tenant.startAt, new Date(+tenant.startAt + 12 * hour));
        if (busy.status !== 'AVAILABLE') throw new Error('Google test calendar is unavailable');
        const freeStart = Array.from({ length: 12 }, (_, index) => +tenant.startAt + index * hour)
          .find((start) => !busy.busy.some(({ startAt, endAt }) => +startAt < start + hour && +endAt > start));
        if (freeStart === undefined) throw new Error('Google test calendar has no free synthetic slot');
        const slot = new HmacSlotToken(d.keys).issue({ tenantId: tenant.tenantId, callId: tenant.callId,
          serviceId: tenant.serviceId, startAt: new Date(freeStart), endAt: new Date(freeStart + hour),
          configVersion: tenant.configVersion }, new Date());
        const submitBooking = (backend: Backend) => submit(backend, tenant, 'bookings', {
          slot_id: slot, client_name: 'Gloso Synthetic Restart Test', contact_phone: '+12025550190',
          problem_description: 'Synthetic V-04 restart test',
        });

        first = await startBackend(d, base);
        expect((await submitBooking(first)).body).toMatchObject({ status: 'PENDING_VERIFICATION' });
        expect(created).toBe(true);
        const operations = await d.operations(tenant);
        expect(operations).toHaveLength(1);
        const operationId: string = operations[0].operation_id;
        expect(operations[0]).toMatchObject({ status: 'UNCERTAIN', dispatch_attempt: 1 });
        expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: operationId });
        expect((await d.audit(tenant.tenantId))?.payload.outcome).toBeNull();
        expect(matchedReads).toBe(0);
        first.assertSafeLogs();
        expect(await first.stop('SIGKILL')).toBeNull();
        first = undefined;

        inspectEnabled = true;
        restarted = await startBackend(d, base);
        expect(matchedReads).toBe(1);
        expect(await d.operation(operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED', dispatch_attempt: 1 });
        expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
        expect(await d.session(tenant)).toMatchObject({ handling_state: 'HANDLED', primary_operation_id: operationId });
        expect((await d.audit(tenant.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
        expect((await submitBooking(restarted)).body).toMatchObject({
          status: 'OPERATION_REPLAY', operation_status: 'COMPLETED', result_code: 'BOOKED',
        });
        expect(inserts).toBe(1);
        restarted.assertSafeLogs();
      } finally {
        await first?.stop(); await restarted?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }, 60_000);
});

describe('two backend processes + external mock provider on isolated PostgreSQL', () => {
  it('one simultaneous identical booking yields exactly one insert and one outcome', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      let first: Backend | undefined; let second: Backend | undefined;
      try {
        const t = await d.makeTenant();
        await mock(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'HOLD_BEFORE_INSERT' });
        first = await startBackend(d, base); second = await startBackend(d, base);
        const slot = new HmacSlotToken(d.keys).issue({ tenantId: t.tenantId, callId: t.callId,
          serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());

        // Backend 1 is inside the single authorized Calendar call; the event
        // does not exist yet, so a concurrent copy of the same booking must not
        // become a second dispatch right.
        const pending = book(first, t, slot);
        await waitFor(async () => (await state(base)).holding, 'HOLD');
        expect(await state(base)).toMatchObject({ createdEventCount: 0, createAttempts: 1 });

        const concurrent = await book(second, t, slot);
        expect(concurrent.status).toBe(200);
        // The same stable key replays the in-flight operation; it never opens a
        // second dispatch right even though the provider event is not visible yet.
        expect(concurrent.body).toMatchObject({ status: 'OPERATION_REPLAY', operation_kind: 'BOOKING',
          operation_status: 'PENDING' });

        await mock(base, '/__mock__/release-create');
        expect((await pending).body).toMatchObject({ status: 'BOOKED',
          notification_status: 'ACCEPTED_BY_PROVIDER' });

        expect(await state(base)).toMatchObject({ createdEventCount: 1, createAttempts: 1 });
        const operations = await d.operations(t);
        expect(operations.filter((o) => o.kind === 'BOOKING')).toHaveLength(1);
        expect(operations.filter((o) => o.kind === 'BOOKING_SMS')).toHaveLength(1);
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
        first.assertSafeLogs(); second.assertSafeLogs();
      } finally {
        await mock(base, '/__mock__/release-create').catch(() => {});
        await first?.stop(); await second?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it('a completed insert whose response was lost is resolved after restart without a second insert', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      let first: Backend | undefined; let restarted: Backend | undefined;
      try {
        const t = await d.makeTenant();
        await mock(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'INSERTED_RESPONSE_LOST' });
        // Recovery reads are unavailable until access is restored; that keeps
        // the post-UNKNOWN in-memory reconciliation from resolving prematurely
        // and models the documented "inspect unavailable" evidence gap.
        await mock(base, '/__mock__/inspect-unavailable', { profileRef: 'mock', unavailable: true });
        first = await startBackend(d, base);
        const slotCodec = new HmacSlotToken(d.keys);
        const slot = slotCodec.issue({ tenantId: t.tenantId, callId: t.callId, serviceId: t.serviceId,
          startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());

        expect((await book(first, t, slot)).body).toMatchObject({ status: 'PENDING_VERIFICATION' });
        const operation = (await d.operations(t)).find((o) => o.kind === 'BOOKING');
        expect(operation).toMatchObject({ status: 'UNCERTAIN', result_code: null });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED',
          operation_id: operation.operation_id });
        expect(await d.alerts(t.tenantId)).toMatchObject([
          { category: 'CALENDAR_RECOVERY_REQUIRED', code: 'CALENDAR_OUTCOME_UNKNOWN' }]);
        expect(await state(base)).toMatchObject({ createdEventCount: 1, createAttempts: 1 });

        // No new attempt over an unknown external action: the stable key replays
        // the original ambiguous result, and even a different slot is refused.
        expect((await book(first, t, slot)).body).toMatchObject({ status: 'OPERATION_REPLAY',
          operation_status: 'UNCERTAIN' });
        const otherSlot = slotCodec.issue({ tenantId: t.tenantId, callId: t.callId, serviceId: t.serviceId,
          startAt: new Date(t.startAt.getTime() + 7_200_000), endAt: new Date(t.endAt.getTime() + 7_200_000),
          configVersion: t.configVersion }, new Date());
        expect((await book(first, t, otherSlot)).body).toMatchObject({ status: 'PENDING_VERIFICATION' });
        expect(await state(base)).toMatchObject({ createdEventCount: 1, createAttempts: 1 });

        expect(await first.stop()).toBe(0); first.assertSafeLogs(); first = undefined;
        // The provider outlives the backend: the original event is still there,
        // and the startup restart pass must resolve it read-only once the
        // original calendar is readable again.
        await mock(base, '/__mock__/inspect-unavailable', { profileRef: 'mock', unavailable: false });
        restarted = await startBackend(d, base);
        expect(await state(base)).toMatchObject({ createdEventCount: 1, createAttempts: 1 });
        expect(await d.operation(operation.operation_id)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
        expect(await d.alerts(t.tenantId)).toHaveLength(1);
      } finally {
        await first?.stop(); await restarted?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it('an in-flight insert is never treated as NOT_FOUND: a live gate cannot be released', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      let app: Backend | undefined;
      try {
        const t = await d.makeTenant();
        await mock(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'HOLD_BEFORE_INSERT' });
        app = await startBackend(d, base);
        const slot = new HmacSlotToken(d.keys).issue({ tenantId: t.tenantId, callId: t.callId,
          serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());

        const pending = book(app, t, slot);
        await waitFor(async () => (await state(base)).holding, 'HOLD');
        expect((await state(base)).createdEventCount).toBe(0);
        const gate = (await d.client.query(
          'SELECT operation_id, owner_version::text AS version FROM booking_gates WHERE tenant_id=$1',
          [t.tenantId])).rows[0];
        const checked = await adminPost(app, t.tenantId, '/recovery/check',
          { owner_version: gate.version, operation_id: gate.operation_id });
        expect(checked.status).toBe(409);
        expect(checked.body).toMatchObject({ code: 'OPERATION_IN_PROGRESS' });

        await mock(base, '/__mock__/release-create');
        expect((await pending).body).toMatchObject({ status: 'BOOKED' });
        expect(await state(base)).toMatchObject({ createdEventCount: 1, createAttempts: 1 });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
      } finally {
        await mock(base, '/__mock__/release-create').catch(() => {});
        await app?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it.each([
    ['DUPLICATE_MATCHED', 'MATCHED', 1],
    ['DUPLICATE_MISMATCH', 'MISMATCH', 1],
    ['HTTP_503_WITHOUT_INSERT', 'NOT_FOUND', 0],
    ['HTTP_503_AFTER_INSERT', 'MATCHED', 1],
  ] as const)('uses evidence rather than the insert response for %s', async (script, observation, eventCount) => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      let first: Backend | undefined; let restarted: Backend | undefined;
      try {
        const t = await d.makeTenant();
        await mock(base, '/__mock__/next-create', { profileRef: 'mock', outcome: script });
        await mock(base, '/__mock__/inspect-unavailable', { profileRef: 'mock', unavailable: true });
        first = await startBackend(d, base);
        const slot = new HmacSlotToken(d.keys).issue({ tenantId: t.tenantId, callId: t.callId,
          serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());
        expect((await book(first, t, slot)).body).toMatchObject({ status: 'PENDING_VERIFICATION' });
        expect(await state(base)).toMatchObject({ createAttempts: 1, createdEventCount: eventCount });
        const gate = await d.bookingGate(t.tenantId);
        expect(gate).toMatchObject({ state: 'RECOVERY_REQUIRED' });
        expect(await d.operation(gate.operation_id)).toMatchObject({ status: 'UNCERTAIN', dispatch_attempt: 1 });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBeNull();
        await first.stop();

        restarted = await startBackend(d, base);
        expect((await book(restarted, t, slot)).body).toMatchObject({ status: 'OPERATION_REPLAY', operation_status: 'UNCERTAIN' });
        await mock(base, '/__mock__/inspect-unavailable', { profileRef: 'mock', unavailable: false });
        const identity = { owner_version: gate.owner_version, operation_id: gate.operation_id };
        const checked = await adminPost(restarted, t.tenantId, '/recovery/check', identity);
        const eligible = observation === 'MATCHED' ? 'CONFIRMED_CREATED' : null;
        expect(checked).toMatchObject({ status: 200, body: { status: 'CHECKED',
          gate: { state: 'RECOVERY_REQUIRED' }, check: { observation, eligible_outcome: eligible } } });
        const { check_id } = checked.body.check as { check_id: string };
        const resolve = (outcome: string) => adminPost(restarted!, t.tenantId, '/recovery/resolve',
          { ...identity, check_id, outcome });

        expect(await resolve('CONFIRMED_NOT_CREATED')).toMatchObject({ status: 409,
          body: { code: 'RECOVERY_EVIDENCE_REQUIRED' } });
        const resolved = await resolve('CONFIRMED_CREATED');
        if (eligible === null) {
          expect(resolved).toMatchObject({ status: 409, body: { code: 'RECOVERY_EVIDENCE_REQUIRED' } });
          expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED' });
          expect((await d.audit(t.tenantId))?.payload.outcome).toBeNull();
        } else {
          expect(resolved).toMatchObject({ status: 200, body: { status: 'RESOLVED', gate: { state: 'IDLE' } } });
          expect(await resolve('CONFIRMED_CREATED')).toMatchObject({ status: 409,
            body: { code: 'RECOVERY_VERSION_CONFLICT' } });
          expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
        }
        expect(await state(base)).toMatchObject({ createAttempts: 1, createdEventCount: eventCount });
        expect(await mock(base, '/__mock__/sms-state')).toMatchObject({ attempts: 0 });
        first.assertSafeLogs(); restarted.assertSafeLogs();
      } finally {
        await first?.stop(); await restarted?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it.each(['active', 'crashed'] as const)('keeps recovery required during an insert with an %s original backend', async (owner) => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      let first: Backend | undefined; let second: Backend | undefined;
      try {
        const t = await d.makeTenant();
        await mock(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'HOLD_BEFORE_INSERT' });
        first = await startBackend(d, base);
        const slot = new HmacSlotToken(d.keys).issue({ tenantId: t.tenantId, callId: t.callId,
          serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());
        const pending = book(first, t, slot).catch(() => null);
        await waitFor(async () => (await state(base)).holding, 'HOLD');
        if (owner === 'crashed') {
          await first.stop('SIGKILL');
          expect(await pending).toBeNull();
        }
        await d.client.query(`UPDATE booking_gates SET lease_until=clock_timestamp()-interval '1 second' WHERE tenant_id=$1`,
          [t.tenantId]);
        second = await startBackend(d, base);
        const original = await d.bookingGate(t.tenantId);
        expect(original).toMatchObject({ state: 'RECOVERY_REQUIRED' });
        const checked = await adminPost(second, t.tenantId, '/recovery/check',
          { owner_version: original.owner_version, operation_id: original.operation_id });
        expect(checked).toMatchObject({ status: 200, body: { status: 'CHECKED',
          gate: { state: 'RECOVERY_REQUIRED' }, check: { observation: 'NOT_FOUND', eligible_outcome: null } } });
        expect((await book(second, t, slot)).body).toMatchObject({ status: 'OPERATION_REPLAY', operation_status: 'UNCERTAIN' });
        expect(await state(base)).toMatchObject({ createAttempts: 1, createdEventCount: 0 });

        await mock(base, '/__mock__/release-create');
        if (owner === 'active') expect((await pending)?.body).toMatchObject({ status: 'PENDING_VERIFICATION' });
        await waitFor(async () => (await state(base)).createdEventCount === 1, 'INSERT_FINISHED');
        const gate = await d.bookingGate(t.tenantId);
        expect(gate).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: original.operation_id });
        const identity = { owner_version: gate.owner_version, operation_id: gate.operation_id };
        const proof = await adminPost(second, t.tenantId, '/recovery/check', identity);
        expect(proof.body.check).toMatchObject({ observation: 'MATCHED', eligible_outcome: 'CONFIRMED_CREATED' });
        expect(await adminPost(second, t.tenantId, '/recovery/resolve', { ...identity,
          check_id: (proof.body.check as { check_id: string }).check_id, outcome: 'CONFIRMED_CREATED' }))
          .toMatchObject({ status: 200, body: { status: 'RESOLVED', gate: { state: 'IDLE' } } });
        expect(await state(base)).toMatchObject({ createAttempts: 1, createdEventCount: 1 });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
      } finally {
        await mock(base, '/__mock__/release-create').catch(() => {});
        await first?.stop(); await second?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it.each(['RELAY', 'CALENDAR'] as const)('does not resend an in-flight %s SMS after a crash', async (mode) => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      let first: Backend | undefined; let restarted: Backend | undefined;
      try {
        const t = await d.makeTenant({ mode });
        const slot = new HmacSlotToken(d.keys).issue({ tenantId: t.tenantId, callId: t.callId,
          serviceId: t.serviceId, startAt: t.startAt, endAt: t.endAt, configVersion: t.configVersion }, new Date());
        const request = (app: Backend) => mode === 'CALENDAR' ? book(app, t, slot)
          : submit(app, t, 'relay', { preferred_time: { kind: 'ANY' }, intent: 'NEW_REQUEST' });
        await mock(base, '/__mock__/next-sms', { profileRef: 'mock', outcome: 'HOLD_AFTER_ACCEPT' });
        first = await startBackend(d, base);
        const pending = request(first).catch(() => null);
        await waitFor(async () => (await mock(base, '/__mock__/sms-state')).holding === true, 'HOLD_SMS');
        const smsKind = mode === 'CALENDAR' ? 'BOOKING_SMS' : 'RELAY_SMS';
        const original = (await d.operations(t)).find((o) => o.kind === smsKind);
        expect(original).toMatchObject({ status: 'PENDING', dispatch_state: 'AUTHORIZED', dispatch_attempt: 1 });
        expect(JSON.stringify(await d.operations(t))).not.toMatch(/Jan Kowalski|48500111222|szarpanie/);

        await first.stop('SIGKILL');
        expect(await pending).toBeNull();
        restarted = await startBackend(d, base);
        expect((await request(restarted)).body).toMatchObject(mode === 'CALENDAR'
          ? { status: 'OPERATION_REPLAY', operation_status: 'COMPLETED', result_code: 'BOOKED', notification_status: 'PENDING' }
          : { status: 'OPERATION_REPLAY', operation_kind: 'RELAY_SMS', operation_status: 'PENDING', result_code: null });
        await mock(base, '/__mock__/release-sms');
        expect((await mock(base, '/__mock__/sms-state'))).toEqual({ attempts: 1, holding: false });
        expect((await d.operations(t)).filter((o) => o.kind === smsKind)).toEqual([original]);
        const created = mode === 'CALENDAR' ? 1 : 0;
        expect(await state(base)).toMatchObject({ createAttempts: created, createdEventCount: created });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe(mode === 'CALENDAR' ? 'BOOKING_CREATED' : null);
        first.assertSafeLogs(); restarted.assertSafeLogs();
      } finally {
        await mock(base, '/__mock__/release-sms').catch(() => {});
        await first?.stop(); await restarted?.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
