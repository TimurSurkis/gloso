import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { PgBookingRecoveryRepository } from '../../src/infrastructure/database/booking-recovery-repository.js';
import { HttpCalendarPort } from '../../src/infrastructure/http-calendar-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { CheckRecovery, ResolveRecovery } from '../../src/modules/bookings/application/recover-booking.js';
import { RecoveryError } from '../../src/modules/bookings/domain/recovery.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';

type Fixture = Parameters<Parameters<typeof withOperationFixture>[0]>[0];
type Tenant = Awaited<ReturnType<Fixture['makeTenant']>>;

async function startProvider(): Promise<{ server: Server; base: string }> {
  const server = createMockProviderServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function recovery(d: Fixture, base: string) {
  const repository = new PgBookingRecoveryRepository(d.pool, d.codec);
  return { check: new CheckRecovery(repository, new HttpCalendarPort(base)), resolve: new ResolveRecovery(repository) };
}

async function uncertain(d: Fixture, t: Tenant) {
  const claim = await d.claim.execute(d.context(t), d.booking(t));
  if (claim.status !== 'CLAIMED') throw new Error(`claim ${claim.status}`);
  const authorized = await d.authorize.execute(d.context(t), { operationId: claim.operationId,
    ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: t.configVersion });
  if (authorized.status !== 'AUTHORIZED') throw new Error(`authorize ${authorized.status}`);
  const finalized = await d.finalize.execute(d.context(t), { operationId: claim.operationId,
    ownerToken: claim.ownerToken, ownerVersion: authorized.ownerVersion, outcome: { status: 'UNCERTAIN' } }, d.permit);
  if (finalized.status !== 'APPLIED') throw new Error(`finalize ${finalized.status}`);
  return { operationId: claim.operationId, ownerToken: claim.ownerToken };
}

async function rejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(RecoveryError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('booking recovery check/resolve (R-03) on isolated PostgreSQL + external mock provider', () => {
  it('IDLE returns NOT_REQUIRED and never inspects Calendar', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const { check } = recovery(d, base);
        expect(await check.execute(t.tenantId, { owner_version: '0', operation_id: null }))
          .toEqual({ status: 'NOT_REQUIRED', gate: { state: 'IDLE', ownerVersion: '0', operationId: null }, check: null });
        await rejectsCode(check.execute(t.tenantId, { owner_version: '0', operation_id: randomUUID() }),
          'RECOVERY_VERSION_CONFLICT');
      } finally { server.close(); }
    });
  });

  it('MATCHED evidence resolves positively with one audit projection and no second insert', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const { operationId } = await uncertain(d, t);
        const operation = await d.operation(operationId);
        const gate = await d.bookingGate(t.tenantId);
        expect(gate.state).toBe('RECOVERY_REQUIRED');
        // Simulate the already-authorized late insert that the backend never
        // observed: the mock now holds the event with the original markers.
        await fetch(`${base}/calendar/events`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', calendarRef: operation.calendar_ref, eventId: operation.external_ref,
            glosoProtocol: 'booking-v1', glosoOperation: operationId, startAt: 1_000_000, endAt: 4_600_000 }) });
        expect((await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number }).createdEventCount).toBe(1);

        const { check, resolve } = recovery(d, base);
        const checked = await check.execute(t.tenantId, { owner_version: gate.owner_version.toString(), operation_id: operationId });
        expect(checked).toMatchObject({ status: 'CHECKED', gate: { state: 'RECOVERY_REQUIRED',
          ownerVersion: gate.owner_version.toString(), operationId }, check: { observation: 'MATCHED',
          eligibleOutcome: 'CONFIRMED_CREATED' } });
        if (checked.status !== 'CHECKED') throw new Error('unreachable');

        const resolved = await resolve.execute(t.tenantId, { owner_version: gate.owner_version.toString(),
          operation_id: operationId, check_id: checked.check.checkId,
          outcome: 'CONFIRMED_CREATED' }, d.permit);
        expect(resolved).toMatchObject({ status: 'RESOLVED', operationId, outcome: 'CONFIRMED_CREATED',
          gate: { state: 'IDLE', operationId: null } });
        expect(await d.operation(operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED' });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED', primary_operation_id: operationId });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
        const checkRow = await d.client.query('SELECT 1 FROM booking_recovery_checks WHERE tenant_id=$1', [t.tenantId]);
        expect(checkRow.rowCount).toBe(0);
        const actions = await d.client.query("SELECT action FROM admin_actions WHERE tenant_id=$1", [t.tenantId]);
        expect(actions.rows.map((row) => row.action)).toEqual(['RECOVERY_RESOLVED']);
        // resolving never dispatches again
        expect((await (await fetch(`${base}/__mock__/state`)).json() as { createdEventCount: number }).createdEventCount).toBe(1);
      } finally { server.close(); }
    });
  });

  it('NOT_FOUND is stored but cannot be used for a negative resolve', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const { operationId } = await uncertain(d, t);
        const gate = await d.bookingGate(t.tenantId);
        const { check, resolve } = recovery(d, base);
        const checked = await check.execute(t.tenantId, { owner_version: gate.owner_version.toString(), operation_id: operationId });
        expect(checked).toMatchObject({ status: 'CHECKED', check: { observation: 'NOT_FOUND', eligibleOutcome: null } });
        if (checked.status !== 'CHECKED') throw new Error('unreachable');
        await rejectsCode(resolve.execute(t.tenantId, { owner_version: gate.owner_version.toString(),
          operation_id: operationId, check_id: checked.check.checkId,
          outcome: 'CONFIRMED_NOT_CREATED' }, d.permit), 'RECOVERY_EVIDENCE_REQUIRED');
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: operationId });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBeNull();
      } finally { server.close(); }
    });
  });

  it('expired lease with PREPARED operation gives NEVER_AUTHORIZED, blocks the old CAS and resolves negatively', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const claim = await d.claim.execute(d.context(t), d.booking(t));
        if (claim.status !== 'CLAIMED') throw new Error('claim');
        await d.client.query('UPDATE booking_gates SET lease_until=$2 WHERE tenant_id=$1',
          [t.tenantId, new Date(d.now.getTime() - 60_000)]);
        const gate = await d.bookingGate(t.tenantId);
        const { check, resolve } = recovery(d, base);
        const checked = await check.execute(t.tenantId, { owner_version: gate.owner_version.toString(),
          operation_id: claim.operationId });
        expect(checked).toMatchObject({ status: 'CHECKED', gate: { state: 'RECOVERY_REQUIRED',
          operationId: claim.operationId }, check: { observation: 'NEVER_AUTHORIZED', eligibleOutcome: 'CONFIRMED_NOT_CREATED' } });
        if (checked.status !== 'CHECKED') throw new Error('unreachable');
        expect(await d.operation(claim.operationId)).toMatchObject({ status: 'UNCERTAIN', owner_token: null,
          dispatch_state: 'PREPARED', dispatch_attempt: 0 });
        expect(await d.session(t)).toMatchObject({ handling_state: 'UNCERTAIN' });
        expect((await d.alerts(t.tenantId)).map((alert) => alert.code)).toEqual(['CALENDAR_OUTCOME_UNKNOWN']);

        // The first check expires; a later check re-issues the revoked-owner
        // evidence without a Calendar read and still blocks the old CAS.
        await d.client.query('UPDATE booking_recovery_checks SET checked_at=$2,valid_until=$3 WHERE tenant_id=$1',
          [t.tenantId, new Date(d.now.getTime() - 10 * 60_000), new Date(d.now.getTime() - 5 * 60_000)]);
        const rechecked = await check.execute(t.tenantId, { owner_version: checked.gate.ownerVersion,
          operation_id: claim.operationId });
        expect(rechecked).toMatchObject({ status: 'CHECKED', check: { observation: 'NEVER_AUTHORIZED',
          eligibleOutcome: 'CONFIRMED_NOT_CREATED' } });
        if (rechecked.status !== 'CHECKED') throw new Error('recheck');

        const old = await d.authorize.execute(d.context(t), { operationId: claim.operationId,
          ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: t.configVersion });
        expect(old).toMatchObject({ status: 'NOT_AUTHORIZED' });

        await rejectsCode(resolve.execute(t.tenantId, { owner_version: rechecked.gate.ownerVersion,
          operation_id: claim.operationId, check_id: checked.check.checkId,
          outcome: 'CONFIRMED_NOT_CREATED' }, d.permit), 'RECOVERY_CHECK_EXPIRED');
        const resolved = await resolve.execute(t.tenantId, { owner_version: rechecked.gate.ownerVersion,
          operation_id: claim.operationId, check_id: rechecked.check.checkId,
          outcome: 'CONFIRMED_NOT_CREATED' }, d.permit);
        expect(resolved).toMatchObject({ status: 'RESOLVED', outcome: 'CONFIRMED_NOT_CREATED',
          gate: { state: 'IDLE', operationId: null } });
        expect(await d.operation(claim.operationId)).toMatchObject({ status: 'FAILED', result_code: 'REJECTED_NO_EFFECT' });
        expect(await d.session(t)).toMatchObject({ handling_state: 'OPEN', primary_operation_id: null });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('ERROR');
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
      } finally { server.close(); }
    });
  });

  it('rejects a consumed/wrong check, an incorrect outcome and a stale gate version', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const { operationId } = await uncertain(d, t);
        const gate = await d.bookingGate(t.tenantId);
        const ownerVersion = gate.owner_version.toString();
        const { check, resolve } = recovery(d, base);
        const checked = await check.execute(t.tenantId, { owner_version: ownerVersion, operation_id: operationId });
        if (checked.status !== 'CHECKED') throw new Error('check');
        await rejectsCode(resolve.execute(t.tenantId, { owner_version: ownerVersion, operation_id: operationId,
          check_id: randomUUID(), outcome: 'CONFIRMED_NOT_CREATED' }, d.permit), 'RECOVERY_CHECK_EXPIRED');
        await rejectsCode(resolve.execute(t.tenantId, { owner_version: ownerVersion, operation_id: operationId,
          check_id: checked.check.checkId, outcome: 'CONFIRMED_CREATED' }, d.permit), 'RECOVERY_EVIDENCE_REQUIRED');
        await rejectsCode(resolve.execute(t.tenantId, { owner_version: '0', operation_id: operationId,
          check_id: checked.check.checkId, outcome: 'CONFIRMED_NOT_CREATED' }, d.permit), 'RECOVERY_VERSION_CONFLICT');
      } finally { server.close(); }
    });
  });

  it('expired references become a minimal gate without a Calendar lookup', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const callId = randomUUID();
        const operationId = randomUUID();
        const expiresAt = new Date(d.now.getTime() - 3_600_000);
        const firstSeenAt = new Date(d.now.getTime() - 3 * 86_400_000);
        await d.db.execute(sql`INSERT INTO public.call_sessions
          (call_id,tenant_id,provider_profile_ref,admission_key,idempotency_key_id,ai_state,ai_presence,
           usage_state,handling_state,first_seen_at,expires_at,audit_state)
          VALUES (${callId},${t.tenantId},'fixture',${randomBytes(32)},'current','ENDED','NOT_CONNECTED',
            'PENDING','OPEN',${firstSeenAt},${expiresAt},'NONE')`);
        await d.db.execute(sql`INSERT INTO public.operations
          (operation_id,tenant_id,call_id,kind,operation_key,status,provider_profile_ref,calendar_ref,external_ref,
           dispatch_state,dispatch_attempt,first_seen_at,expires_at)
          VALUES (${operationId},${t.tenantId},${callId},'BOOKING',${randomBytes(32)},'UNCERTAIN','mock',
            'expired@example.invalid',${randomBytes(16).toString('hex')},'AUTHORIZED',1,${firstSeenAt},${expiresAt})`);
        await d.client.query(`UPDATE call_sessions SET handling_state='UNCERTAIN',primary_operation_id=$2,
          primary_operation_kind='BOOKING' WHERE call_id=$1`, [callId, operationId]);
        await d.client.query(`UPDATE booking_gates SET state='RECOVERY_REQUIRED',call_id=$2,operation_id=$3,
          operation_kind='BOOKING',operation_expires_at=$4,owner_token=NULL,lease_until=NULL,owner_version=0
          WHERE tenant_id=$1`, [t.tenantId, callId, operationId, expiresAt]);

        const { check } = recovery(d, base);
        await rejectsCode(check.execute(t.tenantId, { owner_version: '0', operation_id: operationId }),
          'RECOVERY_REFERENCES_EXPIRED');
        const gate = await d.bookingGate(t.tenantId);
        expect(gate).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: null, owner_version: '1' });
        expect((await d.client.query('SELECT 1 FROM operations WHERE operation_id=$1', [operationId])).rowCount).toBe(0);
        expect((await d.client.query('SELECT 1 FROM call_sessions WHERE call_id=$1', [callId])).rowCount).toBe(0);
      } finally { server.close(); }
    });
  });
});
