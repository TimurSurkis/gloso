import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { PgCallOperationRepository } from '../../src/infrastructure/database/call-operation-repository.js';
import { ClaimOperation } from '../../src/modules/calls/application/manage-operation.js';
import { keyringConfig } from '../helpers/keyring.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';

describe('single primary operation protocol on isolated PostgreSQL', () => {
  it('claims one BOOKING with a stable external ref, occupies the gate and marks the session IN_PROGRESS', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const result = await d.claim.execute(d.context(tenant), d.booking(tenant));
      expect(result).toMatchObject({ status: 'CLAIMED', ownerVersion: '0', operationId: expect.any(String),
        ownerToken: expect.any(String) });
      if (result.status !== 'CLAIMED') throw new Error('unreachable');

      const operation = await d.operation(result.operationId);
      expect(operation).toMatchObject({ tenant_id: tenant.tenantId, call_id: tenant.callId, kind: 'BOOKING',
        status: 'PENDING', dispatch_state: 'PREPARED', dispatch_attempt: 0, result_code: null,
        calendar_ref: `operation-calendar-1@example.invalid`, provider_profile_ref: 'mock',
        owner_token: result.ownerToken, owner_version: '0' });
      expect(operation.external_ref).toMatch(/^[0-9a-v]{32}$/);
      expect(operation.external_ref).not.toContain('@');
      expect(new Date(operation.expires_at).getTime()).toBe(new Date((await d.session(tenant)).expires_at).getTime());

      const session = await d.session(tenant);
      expect(session).toMatchObject({ handling_state: 'IN_PROGRESS', primary_operation_id: result.operationId,
        primary_operation_kind: 'BOOKING' });

      const gate = await d.bookingGate(tenant.tenantId);
      expect(gate).toMatchObject({ state: 'BUSY', call_id: tenant.callId, operation_id: result.operationId,
        operation_kind: 'BOOKING', owner_token: result.ownerToken, owner_version: '1' });
      expect(new Date(gate.lease_until).getTime()).toBeGreaterThan(d.now.getTime());
    });
  });

  it('claims one RELAY_SMS without a calendar ref or booking gate', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant({ mode: 'CALENDAR' });
      const result = await d.claim.execute(d.context(tenant), { kind: 'RELAY_SMS' });
      if (result.status !== 'CLAIMED') throw new Error('unreachable');
      const operation = await d.operation(result.operationId);
      expect(operation).toMatchObject({ kind: 'RELAY_SMS', status: 'PENDING', dispatch_state: 'PREPARED',
        calendar_ref: null, external_ref: null, provider_profile_ref: 'mock' });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'IN_PROGRESS', primary_operation_kind: 'RELAY_SMS' });
    });
  });

  it('replays the same operation key without a second row, owner or gate change', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const first = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (first.status !== 'CLAIMED') throw new Error('unreachable');
      const gateBefore = await d.bookingGate(tenant.tenantId);
      const replay = await d.claim.execute(d.context(tenant), d.booking(tenant));
      expect(replay).toEqual({ status: 'OPERATION_REPLAY', operationId: first.operationId, operationKind: 'BOOKING',
        operationStatus: 'PENDING', resultCode: null, notificationStatus: null });
      expect(replay).not.toHaveProperty('ownerToken');
      expect(await d.operations(tenant)).toHaveLength(1);
      expect(await d.bookingGate(tenant.tenantId)).toEqual(gateBefore);
    });
  });

  it('refuses a different key while the primary operation is in progress', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const first = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (first.status !== 'CLAIMED') throw new Error('unreachable');
      const other = d.booking(tenant, { startAt: new Date(tenant.startAt.getTime() + 3_600_000),
        endAt: new Date(tenant.endAt.getTime() + 3_600_000) });
      expect(await d.claim.execute(d.context(tenant), other)).toEqual({ status: 'PENDING_VERIFICATION' });
      expect(await d.claim.execute(d.context(tenant), { kind: 'RELAY_SMS' })).toEqual({ status: 'PENDING_VERIFICATION' });
      expect(await d.operations(tenant)).toHaveLength(1);
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ operation_id: first.operationId });
    });
  });

  it('claims one BOOKING_SMS only for a completed same-call booking and replays it', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const parent = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (parent.status !== 'CLAIMED') throw new Error('unreachable');
      const childClaim = { kind: 'BOOKING_SMS' as const, parentOperationId: parent.operationId };

      // Parent is still PENDING: no child row, no session/gate change.
      expect(await d.claim.execute(d.context(tenant), childClaim)).toEqual({ status: 'PARENT_NOT_ELIGIBLE' });
      expect(await d.operations(tenant)).toHaveLength(1);

      const authorized = await d.authorize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: parent.ownerVersion, configVersion: tenant.configVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      await d.finalize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: authorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);
      const sessionBefore = await d.session(tenant);
      const gateBefore = await d.bookingGate(tenant.tenantId);

      const claimed = await d.claim.execute(d.context(tenant), childClaim);
      expect(claimed).toMatchObject({ status: 'CLAIMED', operationKind: 'BOOKING_SMS', ownerVersion: '0',
        providerProfileRef: 'mock', calendarRef: null, externalRef: null, smsRecipient: '+15005550099' });
      if (claimed.status !== 'CLAIMED') throw new Error('unreachable');
      const child = await d.operation(claimed.operationId);
      expect(child).toMatchObject({ tenant_id: tenant.tenantId, call_id: tenant.callId, kind: 'BOOKING_SMS',
        parent_operation_id: parent.operationId, parent_kind: 'BOOKING', status: 'PENDING',
        dispatch_state: 'PREPARED', dispatch_attempt: 0, provider_profile_ref: 'mock',
        calendar_ref: null, external_ref: null, owner_token: claimed.ownerToken });
      // The child notification never changes the primary session or booking gate.
      expect(await d.session(tenant)).toEqual(sessionBefore);
      expect(await d.bookingGate(tenant.tenantId)).toEqual(gateBefore);

      expect(await d.claim.execute(d.context(tenant), childClaim)).toEqual({ status: 'OPERATION_REPLAY',
        operationId: claimed.operationId, operationKind: 'BOOKING_SMS', operationStatus: 'PENDING',
        resultCode: null, notificationStatus: null });
      expect(await d.operations(tenant)).toHaveLength(2);
    });
  });

  it('refuses a BOOKING_SMS child for a foreign, relay or offboarding parent', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const foreign = await d.makeTenant();
      const foreignParent = await d.claim.execute(d.context(foreign), d.booking(foreign));
      if (foreignParent.status !== 'CLAIMED') throw new Error('unreachable');
      expect(await d.claim.execute(d.context(tenant), { kind: 'BOOKING_SMS',
        parentOperationId: foreignParent.operationId })).toEqual({ status: 'PARENT_NOT_ELIGIBLE' });

      const relayTenant = await d.makeTenant();
      const relay = await d.claim.execute(d.context(relayTenant), { kind: 'RELAY_SMS' });
      if (relay.status !== 'CLAIMED') throw new Error('unreachable');
      const relayAuthorized = await d.authorize.execute(d.context(relayTenant), { operationId: relay.operationId,
        ownerToken: relay.ownerToken, ownerVersion: relay.ownerVersion });
      if (relayAuthorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      await d.finalize.execute(d.context(relayTenant), { operationId: relay.operationId,
        ownerToken: relay.ownerToken, ownerVersion: relayAuthorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' } }, d.permit);
      expect(await d.claim.execute(d.context(relayTenant), { kind: 'BOOKING_SMS',
        parentOperationId: relay.operationId })).toEqual({ status: 'PARENT_NOT_ELIGIBLE' });

      const offboarding = await d.makeTenant();
      const offParent = await d.claim.execute(d.context(offboarding), d.booking(offboarding));
      if (offParent.status !== 'CLAIMED') throw new Error('unreachable');
      const offAuthorized = await d.authorize.execute(d.context(offboarding), { operationId: offParent.operationId,
        ownerToken: offParent.ownerToken, ownerVersion: offParent.ownerVersion,
        configVersion: offboarding.configVersion });
      if (offAuthorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      await d.finalize.execute(d.context(offboarding), { operationId: offParent.operationId,
        ownerToken: offParent.ownerToken, ownerVersion: offAuthorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);
      await d.client.query(`UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=now(),
        erase_after=now()+interval '336 hours' WHERE tenant_id=$1`, [offboarding.tenantId]);
      expect(await d.claim.execute(d.context(offboarding), { kind: 'BOOKING_SMS',
        parentOperationId: offParent.operationId })).toEqual({ status: 'TENANT_NOT_SERVICEABLE' });
    });
  });

  it('finalizes a BOOKING_SMS child without touching session handling or the booking gate', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const parent = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (parent.status !== 'CLAIMED') throw new Error('unreachable');
      const parentAuthorized = await d.authorize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: parent.ownerVersion, configVersion: tenant.configVersion });
      if (parentAuthorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      await d.finalize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: parentAuthorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);
      const sessionBefore = await d.session(tenant);
      const gateBefore = await d.bookingGate(tenant.tenantId);

      const child = await d.claim.execute(d.context(tenant), { kind: 'BOOKING_SMS',
        parentOperationId: parent.operationId });
      if (child.status !== 'CLAIMED') throw new Error('unreachable');
      const authorized = await d.authorize.execute(d.context(tenant), { operationId: child.operationId,
        ownerToken: child.ownerToken, ownerVersion: child.ownerVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');

      const request = { operationId: child.operationId, ownerToken: child.ownerToken,
        ownerVersion: authorized.ownerVersion,
        outcome: { status: 'COMPLETED' as const, resultCode: 'ACCEPTED_BY_PROVIDER' as const } };
      expect(await d.finalize.execute(d.context(tenant), request, d.permit))
        .toEqual({ status: 'APPLIED', operationStatus: 'COMPLETED', handlingState: 'HANDLED' });
      expect(await d.operation(child.operationId)).toMatchObject({ status: 'COMPLETED',
        result_code: 'ACCEPTED_BY_PROVIDER', dispatch_state: 'AUTHORIZED', dispatch_attempt: 1,
        sms_alert_recorded: false });
      expect(await d.operation(parent.operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED' });
      // The child never rewrites the parent's session/gate state or the audit outcome.
      expect(await d.session(tenant)).toEqual(sessionBefore);
      expect(await d.bookingGate(tenant.tenantId)).toEqual(gateBefore);
      expect((await d.audit(tenant.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
      expect(await d.alerts(tenant.tenantId)).toHaveLength(0);

      expect(await d.finalize.execute(d.context(tenant), request, d.permit)).toEqual({ status: 'REPLAY' });
      expect(await d.alerts(tenant.tenantId)).toHaveLength(0);
    });
  });

  it('records one SMS_FAILURE for a failed booking notification and keeps the visit', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const parent = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (parent.status !== 'CLAIMED') throw new Error('unreachable');
      const parentAuthorized = await d.authorize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: parent.ownerVersion, configVersion: tenant.configVersion });
      if (parentAuthorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      await d.finalize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: parentAuthorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);
      const sessionBefore = await d.session(tenant);
      const gateBefore = await d.bookingGate(tenant.tenantId);

      const child = await d.claim.execute(d.context(tenant), { kind: 'BOOKING_SMS',
        parentOperationId: parent.operationId });
      if (child.status !== 'CLAIMED') throw new Error('unreachable');
      const authorized = await d.authorize.execute(d.context(tenant), { operationId: child.operationId,
        ownerToken: child.ownerToken, ownerVersion: child.ownerVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      const request = { operationId: child.operationId, ownerToken: child.ownerToken,
        ownerVersion: authorized.ownerVersion,
        outcome: { status: 'FAILED' as const, resultCode: 'NOT_SENT' as const } };
      expect(await d.finalize.execute(d.context(tenant), request, d.permit))
        .toEqual({ status: 'APPLIED', operationStatus: 'FAILED', handlingState: 'HANDLED' });
      expect(await d.operation(child.operationId)).toMatchObject({ status: 'FAILED', result_code: 'NOT_SENT',
        sms_alert_recorded: true });
      // The confirmed visit stays booked and the notification failure is separate.
      expect(await d.operation(parent.operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED' });
      expect(await d.session(tenant)).toEqual(sessionBefore);
      expect(await d.bookingGate(tenant.tenantId)).toEqual(gateBefore);
      expect((await d.audit(tenant.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
      const alerts = await d.alerts(tenant.tenantId);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ category: 'SMS_FAILURE', code: 'SMS_NOT_SENT',
        requires_review: true, state: 'READY', owner_token: null });
      expect(new Date(alerts[0].expires_at).getTime())
        .toBeLessThanOrEqual(new Date((await d.operation(child.operationId)).expires_at).getTime());

      expect(await d.finalize.execute(d.context(tenant), request, d.permit)).toEqual({ status: 'REPLAY' });
      expect(await d.alerts(tenant.tenantId)).toHaveLength(1);
    });
  });

  it('keeps an unknown booking notification UNCERTAIN without holding the booking gate', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const parent = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (parent.status !== 'CLAIMED') throw new Error('unreachable');
      const parentAuthorized = await d.authorize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: parent.ownerVersion, configVersion: tenant.configVersion });
      if (parentAuthorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      await d.finalize.execute(d.context(tenant), { operationId: parent.operationId,
        ownerToken: parent.ownerToken, ownerVersion: parentAuthorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);

      const child = await d.claim.execute(d.context(tenant), { kind: 'BOOKING_SMS',
        parentOperationId: parent.operationId });
      if (child.status !== 'CLAIMED') throw new Error('unreachable');
      const authorized = await d.authorize.execute(d.context(tenant), { operationId: child.operationId,
        ownerToken: child.ownerToken, ownerVersion: child.ownerVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      expect(await d.finalize.execute(d.context(tenant), { operationId: child.operationId,
        ownerToken: child.ownerToken, ownerVersion: authorized.ownerVersion,
        outcome: { status: 'UNCERTAIN' } }, d.permit))
        .toEqual({ status: 'APPLIED', operationStatus: 'UNCERTAIN', handlingState: 'HANDLED' });
      expect(await d.operation(child.operationId)).toMatchObject({ status: 'UNCERTAIN', result_code: null,
        sms_alert_recorded: true });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'HANDLED',
        primary_operation_id: parent.operationId, primary_operation_kind: 'BOOKING' });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE', call_id: null,
        operation_id: null, recovery_alert_recorded: false });
      const alerts = await d.alerts(tenant.tenantId);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ category: 'SMS_FAILURE', code: 'SMS_OUTCOME_UNKNOWN',
        requires_review: true });
      expect((await d.audit(tenant.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
    });
  });

  it('rejects a COMPLETED booking notification before authorization', async () => {
    await withOperationFixture(async (d) => {
      const booked = await d.makeTenant();
      const booking = await d.claim.execute(d.context(booked), d.booking(booked));
      if (booking.status !== 'CLAIMED') throw new Error('unreachable');
      const bookingAuthorized = await d.authorize.execute(d.context(booked), { operationId: booking.operationId,
        ownerToken: booking.ownerToken, ownerVersion: booking.ownerVersion,
        configVersion: booked.configVersion });
      if (bookingAuthorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      await d.finalize.execute(d.context(booked), { operationId: booking.operationId,
        ownerToken: booking.ownerToken, ownerVersion: bookingAuthorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);
      const child = await d.claim.execute(d.context(booked), { kind: 'BOOKING_SMS',
        parentOperationId: booking.operationId });
      if (child.status !== 'CLAIMED') throw new Error('unreachable');
      expect(await d.finalize.execute(d.context(booked), { operationId: child.operationId,
        ownerToken: child.ownerToken, ownerVersion: child.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' } }, d.permit))
        .toEqual({ status: 'INVALID_TRANSITION' });
      expect(await d.operation(child.operationId)).toMatchObject({ status: 'PENDING', dispatch_state: 'PREPARED' });
    });
  });

  it('returns CALL_ALREADY_HANDLED for any new key after a completed operation', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const claim = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      const authorized = await d.authorize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: tenant.configVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      const done = await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: authorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);
      expect(done).toMatchObject({ status: 'APPLIED', operationStatus: 'COMPLETED', handlingState: 'HANDLED' });

      const other = d.booking(tenant, { startAt: new Date(tenant.startAt.getTime() + 3_600_000),
        endAt: new Date(tenant.endAt.getTime() + 3_600_000) });
      expect(await d.claim.execute(d.context(tenant), other)).toEqual({ status: 'CALL_ALREADY_HANDLED' });
      expect(await d.claim.execute(d.context(tenant), { kind: 'RELAY_SMS' })).toEqual({ status: 'CALL_ALREADY_HANDLED' });
    });
  });

  it('allows a different slot after a proven FAILED booking and never reuses the failed key', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const claim = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      const failed = await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion,
        outcome: { status: 'FAILED', resultCode: 'SLOT_CONFLICT' } }, d.permit);
      expect(failed).toMatchObject({ status: 'APPLIED', operationStatus: 'FAILED', handlingState: 'OPEN' });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'OPEN', primary_operation_id: null,
        primary_operation_kind: null });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null,
        owner_token: null, lease_until: null });

      expect(await d.claim.execute(d.context(tenant), d.booking(tenant))).toMatchObject({ status: 'OPERATION_REPLAY',
        operationStatus: 'FAILED', resultCode: 'SLOT_CONFLICT' });
      const other = d.booking(tenant, { startAt: new Date(tenant.startAt.getTime() + 3_600_000),
        endAt: new Date(tenant.endAt.getTime() + 3_600_000) });
      expect(await d.claim.execute(d.context(tenant), other)).toMatchObject({ status: 'CLAIMED' });
      expect(await d.operations(tenant)).toHaveLength(2);
    });
  });

  it('refuses new work for a non-active, expired, offboarding or recovering tenant', async () => {
    await withOperationFixture(async (d) => {
      const admitted = await d.makeTenant({ aiState: 'ADMITTED' });
      expect(await d.claim.execute(d.context(admitted), d.booking(admitted))).toEqual({ status: 'CALL_NOT_ACTIVE' });

      const expired = await d.makeTenant({ expired: true });
      expect(await d.claim.execute(d.context(expired), d.booking(expired))).toEqual({ status: 'CALL_CONTEXT_EXPIRED' });

      const offboarding = await d.makeTenant({ lifecycle: 'OFFBOARDING' });
      expect(await d.claim.execute(d.context(offboarding), d.booking(offboarding)))
        .toEqual({ status: 'TENANT_NOT_SERVICEABLE' });

      const recovering = await d.makeTenant({ bookingGate: 'RECOVERY_REQUIRED' });
      expect(await d.claim.execute(d.context(recovering), d.booking(recovering)))
        .toEqual({ status: 'PENDING_VERIFICATION' });
      expect(await d.operations(recovering)).toHaveLength(0);
    });
  });

  it('rejects stale slot facts without creating an operation or touching the gate', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      expect(await d.claim.execute(d.context(tenant), d.booking(tenant, { configVersion: '8' })))
        .toEqual({ status: 'STALE_SLOT' });
      expect(await d.claim.execute(d.context(tenant), d.booking(tenant, { serviceId: randomUUID() })))
        .toEqual({ status: 'SERVICE_NOT_FOUND' });
      expect(await d.claim.execute(d.context(tenant), d.booking(tenant,
        { startAt: new Date(tenant.startAt.getTime() + 1_800_000) }))).toEqual({ status: 'STALE_SLOT' });
      const disabled = await d.makeTenant({ serviceEnabled: false });
      expect(await d.claim.execute(d.context(disabled), d.booking(disabled))).toEqual({ status: 'STALE_SLOT' });
      for (const id of [tenant, disabled]) {
        expect(await d.operations(id)).toHaveLength(0);
        expect(await d.session(id)).toMatchObject({ handling_state: 'OPEN' });
        expect(await d.bookingGate(id.tenantId)).toMatchObject({ state: 'IDLE' });
      }
    });
  });

  it('authorizes exactly one dispatch with owner/version and live config checks', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const claim = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      const base = { operationId: claim.operationId, ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion };
      expect(await d.authorize.execute(d.context(tenant), { ...base, configVersion: '8' }))
        .toEqual({ status: 'NOT_AUTHORIZED', reason: 'CONFIG_CHANGED' });
      expect(await d.authorize.execute(d.context(tenant), { ...base, ownerToken: randomUUID(),
        configVersion: tenant.configVersion })).toEqual({ status: 'NOT_AUTHORIZED', reason: 'OWNER_MISMATCH' });
      expect(await d.authorize.execute(d.context(tenant), { ...base, configVersion: tenant.configVersion }))
        .toMatchObject({ status: 'AUTHORIZED', operationId: claim.operationId, ownerVersion: '1', dispatchAttempt: 1 });
      expect(await d.operation(claim.operationId)).toMatchObject({ status: 'PENDING', dispatch_state: 'AUTHORIZED',
        dispatch_attempt: 1, owner_version: '1' });
      expect(await d.authorize.execute(d.context(tenant), { ...base, configVersion: tenant.configVersion }))
        .toEqual({ status: 'NOT_AUTHORIZED', reason: 'OWNER_MISMATCH' });
    });
  });

  it('blocks authorization after a mode change or a revoked gate lease', async () => {
    await withOperationFixture(async (d) => {
      const switched = await d.makeTenant();
      const claim = await d.claim.execute(d.context(switched), d.booking(switched));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      await d.client.query(`UPDATE tenant_config SET mode='RELAY',calendar_ref=NULL,calendar_profile_ref=NULL
        WHERE tenant_id=$1`, [switched.tenantId]);
      expect(await d.authorize.execute(d.context(switched), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: switched.configVersion }))
        .toEqual({ status: 'NOT_AUTHORIZED', reason: 'CONFIG_CHANGED' });

      const revoked = await d.makeTenant();
      const second = await d.claim.execute(d.context(revoked), d.booking(revoked));
      if (second.status !== 'CLAIMED') throw new Error('unreachable');
      await d.client.query(`UPDATE booking_gates SET state='RECOVERY_REQUIRED',owner_token=NULL,lease_until=NULL
        WHERE tenant_id=$1`, [revoked.tenantId]);
      expect(await d.authorize.execute(d.context(revoked), { operationId: second.operationId,
        ownerToken: second.ownerToken, ownerVersion: second.ownerVersion, configVersion: revoked.configVersion }))
        .toEqual({ status: 'NOT_AUTHORIZED', reason: 'GATE_NOT_HELD' });
    });
  });

  it('finalizes a BOOKING as HANDLED, releases the gate and records BOOKING_CREATED', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const claim = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      expect(await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit))
        .toEqual({ status: 'INVALID_TRANSITION' });

      const authorized = await d.authorize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: tenant.configVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      const request = { operationId: claim.operationId, ownerToken: claim.ownerToken,
        ownerVersion: authorized.ownerVersion, outcome: { status: 'COMPLETED' as const, resultCode: 'BOOKED' as const } };
      expect(await d.finalize.execute(d.context(tenant), request, d.permit))
        .toEqual({ status: 'APPLIED', operationStatus: 'COMPLETED', handlingState: 'HANDLED' });
      expect(await d.operation(claim.operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED',
        owner_version: '2' });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'HANDLED',
        primary_operation_id: claim.operationId, primary_operation_kind: 'BOOKING' });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE', call_id: null,
        operation_id: null, operation_kind: null, operation_expires_at: null, owner_token: null, lease_until: null,
        recovery_alert_recorded: false, owner_version: '2' });
      expect((await d.audit(tenant.tenantId))?.payload).toEqual({ chargedMinutes: null, outcome: 'BOOKING_CREATED' });

      expect(await d.finalize.execute(d.context(tenant), request, d.permit)).toEqual({ status: 'REPLAY' });
      expect(await d.finalize.execute(d.context(tenant), { ...request,
        outcome: { status: 'FAILED', resultCode: 'SLOT_CONFLICT' } }, d.permit))
        .toEqual({ status: 'OWNER_MISMATCH' });
      expect(await d.operations(tenant)).toHaveLength(1);
    });
  });

  it('finalizes a RELAY_SMS as HANDLED and records RELAY_SENT without a booking gate', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant({ mode: 'RELAY' });
      const claim = await d.claim.execute(d.context(tenant), { kind: 'RELAY_SMS' });
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      const authorized = await d.authorize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      expect(await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: authorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' } }, d.permit))
        .toEqual({ status: 'APPLIED', operationStatus: 'COMPLETED', handlingState: 'HANDLED' });
      expect(await d.operation(claim.operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'ACCEPTED_BY_PROVIDER' });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'HANDLED' });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE' });
      expect((await d.audit(tenant.tenantId))?.payload.outcome).toBe('RELAY_SENT');
    });
  });

  it('turns an unknown BOOKING outcome into session UNCERTAIN, a held gate and one safe alert', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const claim = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      const authorized = await d.authorize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: tenant.configVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      expect(await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: authorized.ownerVersion,
        outcome: { status: 'UNCERTAIN' } }, d.permit))
        .toEqual({ status: 'APPLIED', operationStatus: 'UNCERTAIN', handlingState: 'UNCERTAIN' });

      expect(await d.operation(claim.operationId)).toMatchObject({ status: 'UNCERTAIN', result_code: null });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'UNCERTAIN',
        primary_operation_id: claim.operationId, primary_operation_kind: 'BOOKING' });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED',
        call_id: tenant.callId, operation_id: claim.operationId, operation_kind: 'BOOKING',
        owner_token: null, lease_until: null, recovery_alert_recorded: true });
      const alerts = await d.alerts(tenant.tenantId);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ category: 'CALENDAR_RECOVERY_REQUIRED', code: 'CALENDAR_OUTCOME_UNKNOWN',
        requires_review: true, state: 'READY', owner_token: null });
      expect(new Date(alerts[0].expires_at).getTime())
        .toBeLessThanOrEqual(new Date((await d.operation(claim.operationId)).expires_at).getTime());
      expect((await d.audit(tenant.tenantId))?.payload.outcome).toBeNull();
      expect(await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: authorized.ownerVersion, outcome: { status: 'UNCERTAIN' } }, d.permit))
        .toEqual({ status: 'REPLAY' });
      expect(await d.alerts(tenant.tenantId)).toHaveLength(1);
    });
  });

  it('records a proven FAILED booking as ERROR without inventing a visit or charge', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const claim = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      expect(await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion,
        outcome: { status: 'FAILED', resultCode: 'CALENDAR_UNAVAILABLE_BEFORE_CREATE' } }, d.permit))
        .toMatchObject({ status: 'APPLIED', operationStatus: 'FAILED', handlingState: 'OPEN' });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'OPEN', primary_operation_id: null,
        usage_state: 'PENDING', charged_minutes: null });
      expect((await d.audit(tenant.tenantId))?.payload).toEqual({ chargedMinutes: null, outcome: 'ERROR' });
      expect(await d.alerts(tenant.tenantId)).toHaveLength(0);
    });
  });

  it('rejects finalize with a foreign owner or version and keeps the intent intact', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const claim = await d.claim.execute(d.context(tenant), d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('unreachable');
      const authorized = await d.authorize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, configVersion: tenant.configVersion });
      if (authorized.status !== 'AUTHORIZED') throw new Error('unreachable');
      const outcome = { status: 'COMPLETED' as const, resultCode: 'BOOKED' as const };
      expect(await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: randomUUID(), ownerVersion: authorized.ownerVersion, outcome }, d.permit))
        .toEqual({ status: 'OWNER_MISMATCH' });
      expect(await d.finalize.execute(d.context(tenant), { operationId: claim.operationId,
        ownerToken: claim.ownerToken, ownerVersion: claim.ownerVersion, outcome }, d.permit))
        .toEqual({ status: 'OWNER_MISMATCH' });
      expect(await d.operation(claim.operationId)).toMatchObject({ status: 'PENDING', dispatch_state: 'AUTHORIZED' });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'BUSY' });
    });
  });

  it('uses the session-pinned idempotency generation across key rotation', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const oldSecret = randomBytes(32).toString('hex');
      const oldConfig = keyringConfig();
      oldConfig.idempotency = { write_key_id: 'old', keys: [{ id: 'old', secret_hex: oldSecret }] };
      const newConfig = keyringConfig();
      newConfig.idempotency = { write_key_id: 'current', keys: [{ id: 'old', secret_hex: oldSecret },
        { id: 'current', secret_hex: randomBytes(32).toString('hex') }] };
      await d.client.query("UPDATE call_sessions SET idempotency_key_id='old' WHERE tenant_id=$1", [tenant.tenantId]);
      const oldRepository = new PgCallOperationRepository(d.pool, KeyringSnapshot.parse(JSON.stringify(oldConfig)), d.codec);
      const first = await new ClaimOperation(oldRepository).execute(d.context(tenant), d.booking(tenant));
      if (first.status !== 'CLAIMED') throw new Error('unreachable');
      const newRepository = new PgCallOperationRepository(d.pool, KeyringSnapshot.parse(JSON.stringify(newConfig)), d.codec);
      expect(await new ClaimOperation(newRepository).execute(d.context(tenant), d.booking(tenant)))
        .toMatchObject({ status: 'OPERATION_REPLAY', operationId: first.operationId });
    });
  });

  it('serializes concurrent claims: one winner, one replay and one pending loser', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const [a, b] = await Promise.all([d.claim.execute(d.context(tenant), d.booking(tenant)),
        d.claim.execute(d.context(tenant), d.booking(tenant))]);
      expect([a.status, b.status].sort()).toEqual(['CLAIMED', 'OPERATION_REPLAY']);
      const winner = (a.status === 'CLAIMED' ? a : b) as Extract<typeof a, { status: 'CLAIMED' }>;
      expect(await d.operations(tenant)).toHaveLength(1);
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ operation_id: winner.operationId });

      const other = await d.makeTenant();
      const [c, e] = await Promise.all([d.claim.execute(d.context(other), d.booking(other)),
        d.claim.execute(d.context(other), d.booking(other, { startAt: new Date(other.startAt.getTime() + 3_600_000),
          endAt: new Date(other.endAt.getTime() + 3_600_000) }))]);
      expect([c.status, e.status].sort()).toEqual(['CLAIMED', 'PENDING_VERIFICATION']);
      expect(await d.operations(other)).toHaveLength(1);
    });
  });
});
