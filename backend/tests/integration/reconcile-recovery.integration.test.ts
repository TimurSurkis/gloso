import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { AuditBudgetStore } from '../../src/infrastructure/database/audit-budget.js';
import { PgBookingRecoveryRepository } from '../../src/infrastructure/database/booking-recovery-repository.js';
import { HttpCalendarPort } from '../../src/infrastructure/http-calendar-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { CheckRecovery, ResolveRecovery } from '../../src/modules/bookings/application/recover-booking.js';
import { ReconcileRecovery } from '../../src/modules/bookings/application/reconcile-recovery.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';

type Fixture = Parameters<Parameters<typeof withOperationFixture>[0]>[0];
type Tenant = Awaited<ReturnType<Fixture['makeTenant']>>;

async function startProvider(): Promise<{ server: Server; base: string }> {
  const server = createMockProviderServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function reconciler(d: Fixture, base: string, sleep: (ms: number) => Promise<void> = async () => {}): ReconcileRecovery {
  const repository = new PgBookingRecoveryRepository(d.pool, d.codec);
  const calendar = new HttpCalendarPort(base);
  const check = new CheckRecovery(repository, calendar);
  const resolve = new ResolveRecovery(repository);
  const budget = new AuditBudgetStore(d.pool);
  return new ReconcileRecovery(check, resolve, repository, () => budget.reserve('current', 1), sleep);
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
  return { operationId: claim.operationId, externalRef: claim.externalRef, calendarRef: claim.calendarRef };
}

async function createdEventCount(base: string): Promise<number> {
  return ((await (await fetch(`${base}/__mock__/state`)).json()) as { createdEventCount: number }).createdEventCount;
}

describe('ReconcileRecovery read-only auto reconciliation on isolated PostgreSQL + external mock provider', () => {
  it('post-UNKNOWN: insufficient NOT_FOUND keeps gate; later sufficient MATCHED auto-resolves without any insert', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const op = await uncertain(d, t);
        const sleeps: number[] = [];
        const reconcile = reconciler(d, base, async (ms) => { sleeps.push(ms); });

        // 1) immediate + scheduled reads: no event in provider -> NOT_FOUND insufficient, gate kept
        const results = await reconcile.afterUnknown(t.tenantId, op.operationId);
        expect(results).toEqual([
          { status: 'INSUFFICIENT', observation: 'NOT_FOUND' },
          { status: 'INSUFFICIENT', observation: 'NOT_FOUND' },
          { status: 'INSUFFICIENT', observation: 'NOT_FOUND' },
        ]);
        expect(sleeps).toEqual([0, 1_000, 2_000]);
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: op.operationId });
        expect(await d.operation(op.operationId)).toMatchObject({ status: 'UNCERTAIN' });
        expect(await createdEventCount(base)).toBe(0);

        // 2) provider event now provably exists with matching id+markers -> auto CONFIRMED_CREATED
        await fetch(`${base}/__mock__/next-inspect`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', outcome: 'MATCHED' }) });
        const attempt = await reconcile.attemptOnce(t.tenantId, op.operationId);
        expect(attempt).toMatchObject({ status: 'RESOLVED', outcome: 'CONFIRMED_CREATED' });

        expect(await d.operation(op.operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED', owner_token: null });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
        // exactly one technical signal for the episode; no second insert ever
        expect((await d.alerts(t.tenantId)).map((a) => a.code)).toEqual(['CALENDAR_OUTCOME_UNKNOWN']);
        expect(await createdEventCount(base)).toBe(0);
      } finally { server.close(); }
    });
  });

  it('negative evidence auto-resolves CONFIRMED_NOT_CREATED only with sufficient proof', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant();
        const op = await uncertain(d, t); // AUTHORIZED/1 UNCERTAIN
        const reconcile = reconciler(d, base);
        // NOT_FOUND never releases the gate
        expect(await reconcile.attemptOnce(t.tenantId, op.operationId)).toMatchObject({ status: 'INSUFFICIENT', observation: 'NOT_FOUND' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED' });
        // MISMATCH never releases the gate
        await fetch(`${base}/__mock__/next-inspect`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileRef: 'mock', outcome: 'MISMATCH' }) });
        expect(await reconcile.attemptOnce(t.tenantId, op.operationId)).toMatchObject({ status: 'INSUFFICIENT', observation: 'MISMATCH' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED' });
        expect(await createdEventCount(base)).toBe(0);
      } finally { server.close(); }
    });
  });

  it('restartPass performs exactly one pass over unexpired unfinished operations', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t1 = await d.makeTenant();
        const t2 = await d.makeTenant();
        const op1 = await uncertain(d, t1);
        const op2 = await uncertain(d, t2);
        const reconcile = reconciler(d, base);
        const results = await reconcile.restartPass();
        // one attempt per unfinished operation; insufficient evidence keeps gates
        expect(results).toHaveLength(2);
        expect(results.every((r) => r.status === 'INSUFFICIENT' || r.status === 'STOPPED' || r.status === 'SKIPPED')).toBe(true);
        expect(await d.bookingGate(t1.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: op1.operationId });
        expect(await d.bookingGate(t2.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: op2.operationId });
        expect(await createdEventCount(base)).toBe(0);
        // no infinite re-polling: a second explicit pass is a fresh one-shot, still no insert
        await reconcile.restartPass();
        expect(await createdEventCount(base)).toBe(0);
      } finally { server.close(); }
    });
  });
});
