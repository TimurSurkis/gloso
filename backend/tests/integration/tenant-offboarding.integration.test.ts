import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AuditBudgetStore } from '../../src/infrastructure/database/audit-budget.js';
import { PgCallAdmissionRepository } from '../../src/infrastructure/database/call-admission-repository.js';
import { PgCallLifecycleRepository } from '../../src/infrastructure/database/call-lifecycle-repository.js';
import { PgTenantOffboardingRepository } from '../../src/infrastructure/database/tenant-offboarding-repository.js';
import { cleanupExpiredData } from '../../src/infrastructure/database/retention.js';
import { BeginOffboarding } from '../../src/modules/tenants/application/begin-offboarding.js';
import { DispatchRelay } from '../../src/modules/relay/application/dispatch-relay.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';

const execute = promisify(execFile);

describe('R-04 operator offboarding', () => {
  it('uses version CAS, atomically revokes PREPARED and returns the same deadlines to concurrent operators', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const trusted = d.context(tenant);
      const claim = await d.claim.execute(trusted, d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('EXPECTED_CLAIM');
      const url = new URL(`postgresql://gloso_test@127.0.0.1:55487/${d.fixture.databaseName}`);
      url.searchParams.set('host', d.fixture.socketDirectory);
      const cli = (version: string, tenantId = tenant.tenantId) => execute(process.execPath, [
        '--import', 'tsx', 'src/commands/tenant-offboard.ts',
        '--tenant-id', tenantId, '--expected-config-version', version,
      ], { env: { PATH: process.env.PATH, NODE_ENV: 'test', PROVIDER_MODE: 'mock',
        LOCAL_DATABASE_URL: url.toString(), LOCAL_CONFIRM_DATABASE: d.fixture.databaseName,
        LOCAL_KEYRING_JSON: JSON.stringify(d.config), DATABASE_URL: 'unused', PGOPTIONS: '-c invalid_setting=unused' } });

      await expect(cli('6')).rejects.toMatchObject({ code: 1, stderr: '',
        stdout: `${JSON.stringify({ tenant_id: tenant.tenantId, code: 'CONFIG_VERSION_CONFLICT' })}\n` });
      expect(await d.operation(claim.operationId)).toMatchObject({ status: 'PENDING', owner_token: claim.ownerToken });
      const [first, second] = await Promise.all([cli('7'), cli('7')]);
      expect(second).toEqual(first);
      expect(first.stderr).toBe('');
      const result = JSON.parse(first.stdout);
      expect(result).toEqual({ tenant_id: tenant.tenantId, code: 'OFFBOARDING',
        offboarded_at: expect.any(String), erase_after: expect.any(String) });
      expect(Date.parse(result.erase_after) - Date.parse(result.offboarded_at)).toBe(336 * 3_600_000);
      expect((await d.client.query('SELECT config_version FROM tenant_config')).rows).toEqual([{ config_version: '8' }]);
      expect((await d.client.query('SELECT actor,action FROM admin_actions')).rows)
        .toEqual([{ actor: 'OPERATOR', action: 'OFFBOARDING_STARTED' }]);
      expect(await d.operation(claim.operationId)).toMatchObject({
        status: 'FAILED', dispatch_attempt: 0, owner_token: null, owner_version: '1',
      });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
      expect(await d.session(tenant)).toMatchObject({ handling_state: 'OPEN', ai_state: 'ACTIVE', usage_state: 'PENDING' });
      expect((await d.audit(tenant.tenantId))?.payload.outcome).toBe('ERROR');
      expect(await d.authorize.execute(trusted, { operationId: claim.operationId, ownerToken: claim.ownerToken,
        ownerVersion: claim.ownerVersion, configVersion: tenant.configVersion })).toMatchObject({ status: 'NOT_AUTHORIZED' });
      expect(await d.claim.execute(trusted, { kind: 'RELAY_SMS' })).toEqual({ status: 'TENANT_NOT_SERVICEABLE' });
      expect(await new PgCallAdmissionRepository(d.pool, d.keys).admit({
        tenantId: tenant.tenantId, providerProfileRef: 'fixture', providerIncomingIdentity: 'new-call',
      })).toEqual({ status: 'REJECTED', reason: 'TENANT_OFFBOARDING', callId: null });
    });
  });

  it('keeps already authorized Calendar ownership and unknown outcomes; cleans an expired tenant to its audit anchor', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const expired = await d.makeTenant({ expired: true, bookingGate: 'RECOVERY_REQUIRED' });
      const budget = new AuditBudgetStore(d.pool);
      const offboarding = new BeginOffboarding(new PgTenantOffboardingRepository(d.pool, d.repository,
        (count) => budget.reserve('current', count)));
      const trusted = d.context(tenant);
      const claim = await d.claim.execute(trusted, d.booking(tenant));
      if (claim.status !== 'CLAIMED') throw new Error('EXPECTED_CLAIM');
      const request = { operationId: claim.operationId, ownerToken: claim.ownerToken,
        ownerVersion: claim.ownerVersion, configVersion: tenant.configVersion };
      const authorized = await d.authorize.execute(trusted, request);
      if (authorized.status !== 'AUTHORIZED') throw new Error('EXPECTED_AUTHORIZATION');
      expect(await offboarding.execute({ tenantId: tenant.tenantId, expectedConfigVersion: '7' }))
        .toMatchObject({ code: 'OFFBOARDING' });
      expect(await d.operation(claim.operationId)).toMatchObject({ status: 'PENDING',
        dispatch_state: 'AUTHORIZED', owner_token: claim.ownerToken, owner_version: authorized.ownerVersion });
      expect(await d.finalize.execute(trusted, { operationId: claim.operationId, ownerToken: claim.ownerToken,
        ownerVersion: authorized.ownerVersion, outcome: { status: 'UNCERTAIN' } }, d.permit)).toMatchObject({ status: 'APPLIED' });
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'RECOVERY_REQUIRED', operation_id: claim.operationId });
      expect((await d.audit(tenant.tenantId))?.payload.outcome).toBeNull();
      const lifecycle = new PgCallLifecycleRepository(d.pool, d.codec);
      const startedAt = new Date((await d.session(tenant)).ai_start_hour);
      expect(await lifecycle.apply(trusted, {
        type: 'ENDED', presence: 'CONNECTED', startedAt, endedAt: d.now, minutes: 2,
      }, d.permit)).toEqual({ status: 'APPLIED' });
      expect((await d.audit(tenant.tenantId))?.payload).toEqual({ outcome: null, chargedMinutes: 2 });

      const audit = (await d.audit(expired.tenantId))?.row;
      const input = { tenantId: expired.tenantId, expectedConfigVersion: '7' };
      await offboarding.execute(input);
      await cleanupExpiredData(d.client);
      expect(await offboarding.execute(input)).toEqual({ code: 'ALREADY_ERASED', tenant_id: expired.tenantId });
      expect((await d.audit(expired.tenantId))?.row).toEqual(audit);
      for (const table of ['tenant_config', 'services', 'pilot_usage', 'call_gates', 'booking_gates', 'call_sessions', 'admin_actions']) {
        expect((await d.client.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [expired.tenantId])).rowCount).toBe(0);
      }
      const absent = randomUUID();
      expect(await offboarding.execute({ tenantId: absent, expectedConfigVersion: '0' }))
        .toEqual({ code: 'TENANT_NOT_FOUND', tenant_id: absent });
    });
  });

  it('serializes a new booking claim racing with offboarding on another connection', async () => {
    await withOperationFixture(async (d) => {
      const tenant = await d.makeTenant();
      const pool = d.fixture.createPool();
      const budget = new AuditBudgetStore(pool);
      const offboarding = new BeginOffboarding(new PgTenantOffboardingRepository(pool, d.repository,
        (count) => budget.reserve('current', count)));
      const [claim, result] = await Promise.all([
        d.claim.execute(d.context(tenant), d.booking(tenant)),
        offboarding.execute({ tenantId: tenant.tenantId, expectedConfigVersion: '7' }),
      ]);
      expect(result.code).toBe('OFFBOARDING');
      if (claim.status === 'CLAIMED') {
        expect(await d.operations(tenant)).toMatchObject([{
          operation_id: claim.operationId, status: 'FAILED', dispatch_attempt: 0, owner_token: null,
        }]);
      } else {
        expect(claim).toEqual({ status: 'TENANT_NOT_SERVICEABLE' });
        expect(await d.operations(tenant)).toHaveLength(0);
      }
      expect(await d.bookingGate(tenant.tenantId)).toMatchObject({ state: 'IDLE', operation_id: null });
    });
  });

  it('stops Relay retries during backoff and cancels an unstarted booking notification without changing the visit', async () => {
    await withOperationFixture(async (d) => {
      const relay = await d.makeTenant({ mode: 'RELAY' });
      const calendar = await d.makeTenant();
      const otherPool = d.fixture.createPool();
      const offboarding = new BeginOffboarding(new PgTenantOffboardingRepository(otherPool, d.repository,
        async () => { throw new Error('NO_PRIMARY_CANCELLATION_EXPECTED'); }));
      let sends = 0;
      const dispatch = new DispatchRelay(d.claim, d.authorize, d.finalize, {
        send: async () => { sends += 1; return { status: 'REJECTED_TRANSIENT_NO_ACCEPT' }; },
      }, async () => {
        expect(await offboarding.execute({ tenantId: relay.tenantId, expectedConfigVersion: '7' }))
          .toMatchObject({ code: 'OFFBOARDING' });
      });
      expect(await dispatch.execute({ trusted: d.context(relay), body: 'Fixture message' }, d.permit))
        .toMatchObject({ status: 'FAILED', resultCode: 'NOT_SENT' });
      expect(sends).toBe(1);
      expect(await d.operations(relay)).toMatchObject([{ dispatch_attempt: 1 }]);

      const trusted = d.context(calendar);
      const booking = await d.claim.execute(trusted, d.booking(calendar));
      if (booking.status !== 'CLAIMED') throw new Error('EXPECTED_CLAIM');
      const owner = { operationId: booking.operationId, ownerToken: booking.ownerToken, ownerVersion: booking.ownerVersion };
      const authorized = await d.authorize.execute(trusted, { ...owner, configVersion: '7' });
      if (authorized.status !== 'AUTHORIZED') throw new Error('EXPECTED_AUTHORIZATION');
      await d.finalize.execute(trusted, { ...owner, ownerVersion: authorized.ownerVersion,
        outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, d.permit);
      const child = await d.claim.execute(trusted, { kind: 'BOOKING_SMS', parentOperationId: booking.operationId });
      if (child.status !== 'CLAIMED') throw new Error('EXPECTED_CHILD');
      await offboarding.execute({ tenantId: calendar.tenantId, expectedConfigVersion: '7' });
      expect(await d.operation(child.operationId)).toMatchObject({
        status: 'FAILED', result_code: 'NOT_SENT', owner_token: null, dispatch_attempt: 0,
      });
      expect(await d.operation(booking.operationId)).toMatchObject({ status: 'COMPLETED', result_code: 'BOOKED' });
      expect(await d.session(calendar)).toMatchObject({ handling_state: 'HANDLED' });
      expect((await d.audit(calendar.tenantId))?.payload.outcome).toBe('BOOKING_CREATED');
    });
  });
});
