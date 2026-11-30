import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { MutateTenant } from '../../src/modules/tenants/application/mutate-tenant.js';
import type { ResourceAssignmentVerifier } from '../../src/modules/tenants/application/create-tenant.js';
import { PgTenantMutationRepository } from '../../src/infrastructure/database/tenant-mutation-repository.js';
import { PgTenantViewRepository } from '../../src/infrastructure/database/tenant-view-repository.js';
import { withTenantAdminFixture, partialTenant, completeTenant, testProfiles } from '../helpers/tenant-admin-fixtures.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { keyringConfig } from '../helpers/keyring.js';
import { adminHttpProcess } from '../helpers/admin-http-process.js';

const patch = (version: string, changes: unknown) => ({ expected_config_version: version, changes });
const service = (id: string | null = null, name = 'Fixture service') => ({ id, name, duration_minutes: 45, enabled: true });
const weekly = () => ({ '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] });
const schedule = (version: string) => ({ expected_config_version: version, minimum_lead_minutes: 60, horizon_days: 14,
  slot_step_minutes: 30, buffer_minutes: 0, close_on_public_holidays: true, schedule: { schema_version: 1, weekly: weekly(), exceptions: [] } });

describe('atomic tenant settings/catalog/schedule mutation', () => {
  it('applies a normalized patch once and preserves paused state, usage/gates, ledger and original created_at', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), completeTenant);
      await d.manage.activate(tenant.tenantId, { expected_config_version: '0' });
      await d.manage.setPaused(tenant.tenantId, { expected_config_version: '0', paused: true });
      const usage = (await d.client.query('SELECT * FROM pilot_usage')).rows;
      const ledger = (await d.client.query('SELECT * FROM tenant_create_keys')).rows;
      const createdAt = (await d.client.query('SELECT created_at FROM tenant_config')).rows[0]!.created_at;
      const view = await d.mutate.patch(tenant.tenantId, patch('1', { display_name: '  New fixture 🚗 ', max_ai_seconds: 240, allowed_contact_countries: ['PL', 'DE'] }));
      expect(view.config_version).toBe('2'); expect(view.config).toMatchObject({ display_name: 'New fixture 🚗', admission_paused: true, max_ai_seconds: 240, allowed_contact_countries: ['DE', 'PL'] });
      const actions = (await d.client.query('SELECT count(*)::int AS n FROM admin_actions')).rows;
      const replay = await d.mutate.patch(tenant.tenantId, patch('2', { display_name: 'New fixture 🚗', allowed_contact_countries: ['DE', 'PL'] }));
      expect(replay).toEqual(view); expect((await d.client.query('SELECT count(*)::int AS n FROM admin_actions')).rows).toEqual(actions);
      await expect(d.mutate.patch(tenant.tenantId, patch('1', { mode: 'CALENDAR' }))).rejects.toMatchObject({ code: 'CONFIG_VERSION_CONFLICT', configVersion: '2' });
      expect((await d.client.query('SELECT * FROM pilot_usage')).rows).toEqual(usage);
      expect((await d.client.query('SELECT * FROM tenant_create_keys')).rows).toEqual(ledger);
      expect((await d.client.query('SELECT created_at FROM tenant_config')).rows[0]!.created_at).toEqual(createdAt);
    });
  });

  it('switches modes during recovery without resetting gates, but blocks changing/removing Calendar or AI principals', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), { ...completeTenant, calendar_ref: 'fixture@example.invalid', calendar_profile_ref: 'local' });
      await d.client.query("UPDATE booking_gates SET state='RECOVERY_REQUIRED',owner_version=8,recovery_alert_recorded=true");
      await d.client.query("UPDATE call_gates SET state='RECOVERY_REQUIRED',owner_version=6");
      const booking = (await d.client.query('SELECT * FROM booking_gates')).rows; const call = (await d.client.query('SELECT * FROM call_gates')).rows;
      expect((await d.mutate.patch(tenant.tenantId, patch('0', { mode: 'CALENDAR' }))).config_version).toBe('1');
      expect((await d.mutate.patch(tenant.tenantId, patch('1', { mode: 'RELAY' }))).config_version).toBe('2');
      await expect(d.mutate.patch(tenant.tenantId, patch('2', { calendar_ref: null, calendar_profile_ref: null }))).rejects.toThrow('RESOURCE_CHANGE_BLOCKED');
      await expect(d.mutate.patch(tenant.tenantId, patch('2', { agent_ref: 'changed', agent_profile_ref: 'local' }))).rejects.toThrow('RESOURCE_CHANGE_BLOCKED');
      const aliases = new MutateTenant(new PgTenantMutationRepository(d.fixture.createPool()), d.verifier, { ...testProfiles, calendar: ['local', 'other'] });
      await expect(aliases.patch(tenant.tenantId, patch('2', { calendar_ref: 'fixture@example.invalid', calendar_profile_ref: 'other' }))).rejects.toThrow('RESOURCE_CHANGE_BLOCKED');
      expect((await d.mutate.patch(tenant.tenantId, patch('2', { calendar_ref: 'fixture@example.invalid', calendar_profile_ref: 'local' }))).config_version).toBe('2');
      expect((await d.client.query('SELECT * FROM booking_gates')).rows).toEqual(booking); expect((await d.client.query('SELECT * FROM call_gates')).rows).toEqual(call);
    });
  });

  it('requires read-only verification outside locks and rechecks config version after verification', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      const verify = vi.fn<ResourceAssignmentVerifier['verify']>(async (resource) => {
        expect((await d.client.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND xact_start IS NOT NULL`)).rows[0]!.n).toBe(0);
        await d.mutate.patch(tenant.tenantId, patch('0', { display_name: 'Concurrent update' }));
        return { status: 'VERIFIED_FOR_ASSIGNMENT', resource };
      });
      const mutate = new MutateTenant(new PgTenantMutationRepository(d.fixture.createPool()), { verify }, testProfiles);
      await expect(mutate.patch(tenant.tenantId, patch('0', { agent_ref: 'candidate', agent_profile_ref: 'local' }))).rejects.toThrow('CONFIG_VERSION_CONFLICT');
      expect(verify).toHaveBeenCalledTimes(1);
      expect((await d.client.query('SELECT display_name,agent_ref,config_version FROM tenant_config')).rows)
        .toEqual([{ display_name: 'Concurrent update', agent_ref: null, config_version: '1' }]);
    });
  });

  it('can finish a partial configuration through verified assignments and activate without resetting defaults', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      const view = await d.mutate.patch(tenant.tenantId, patch('0', { mode: 'CALENDAR', voice_phone: '+15005550006', voice_profile_ref: 'local',
        agent_ref: 'fixture-agent', agent_profile_ref: 'local', calendar_ref: 'fixture@example.invalid', calendar_profile_ref: 'local',
        employee_phone: '512345678', sms_profile_ref: 'local' }));
      expect(view.config_version).toBe('1');
      expect(view.config).toMatchObject({ mode: 'CALENDAR', employee_phone: '+48512345678', max_ai_seconds: 180, horizon_days: 14, slot_step_minutes: 30 });
      expect(await d.manage.activate(tenant.tenantId, { expected_config_version: '1' })).toMatchObject({ status: 'ACTIVATED', configVersion: '1' });
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '0' }]);
    });
  });

  it('rejects unverified/mismatched assignments without partial field changes, and does not reverify a no-op', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), completeTenant);
      const verify = vi.fn<ResourceAssignmentVerifier['verify']>(async () => ({ status: 'UNKNOWN' }));
      const mutate = new MutateTenant(new PgTenantMutationRepository(d.fixture.createPool()), { verify }, testProfiles);
      expect((await mutate.patch(tenant.tenantId, patch('0', { agent_ref: 'fixture-agent', agent_profile_ref: 'local' }))).config_version).toBe('0');
      expect(verify).not.toHaveBeenCalled();
      await expect(mutate.patch(tenant.tenantId, patch('0', { display_name: 'Do not save', agent_ref: 'changed', agent_profile_ref: 'local' }))).rejects.toThrow('RESOURCE_NOT_VERIFIED');
      expect((await d.client.query('SELECT display_name,config_version FROM tenant_config')).rows).toEqual([{ display_name: 'Fixture workshop', config_version: '0' }]);
    });
  });

  it('rechecks gates after verification even when a concurrent recovery transition did not change config version', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), completeTenant);
      const verifier: ResourceAssignmentVerifier = { verify: async (resource) => {
        // Fixture control simulates a separate call/recovery writer while the
        // read-only verifier is awaited. No config_version change is involved.
        await d.client.query("UPDATE call_gates SET state='RECOVERY_REQUIRED',owner_version=owner_version+1");
        return { status: 'VERIFIED_FOR_ASSIGNMENT', resource };
      } };
      const mutate = new MutateTenant(new PgTenantMutationRepository(d.fixture.createPool()), verifier, testProfiles);
      await expect(mutate.patch(tenant.tenantId, patch('0', { agent_ref: 'replacement', agent_profile_ref: 'local' }))).rejects.toThrow('RESOURCE_CHANGE_BLOCKED');
      expect((await d.client.query('SELECT config_version,agent_ref FROM tenant_config')).rows).toEqual([{ config_version: '0', agent_ref: 'fixture-agent' }]);
      expect((await d.client.query('SELECT state FROM call_gates')).rows).toEqual([{ state: 'RECOVERY_REQUIRED' }]);
    });
  });

  it('does not allow an IDLE gate to hide an unfinished AI admission or BOOKING, including expired windows', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), completeTenant); const call = randomUUID();
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp()-interval '8 days' AS time)
        INSERT INTO call_sessions (call_id,tenant_id,provider_profile_ref,admission_key,idempotency_key_id,ai_state,usage_state,first_seen_at,expires_at)
        SELECT $1,$2,'local',$3,'current','ADMITTED','PENDING',time,time+interval '168 hours' FROM instant`, [call, tenant.tenantId, randomBytes(32)]);
      await expect(d.mutate.patch(tenant.tenantId, patch('0', { agent_ref: 'new', agent_profile_ref: 'local' }))).rejects.toThrow('RESOURCE_CHANGE_BLOCKED');
      await d.client.query(`INSERT INTO operations (operation_id,tenant_id,call_id,kind,operation_key,status,provider_profile_ref,calendar_ref,external_ref,owner_token,first_seen_at,expires_at)
        SELECT $1,tenant_id,call_id,'BOOKING',$2,'PENDING','local','fixture-calendar','gloso12345',$3,first_seen_at,expires_at FROM call_sessions`, [randomUUID(), randomBytes(32), randomUUID()]);
      await expect(d.mutate.patch(tenant.tenantId, patch('0', { calendar_ref: 'new@example.invalid', calendar_profile_ref: 'local' }))).rejects.toThrow('RESOURCE_CHANGE_BLOCKED');
      expect((await d.mutate.patch(tenant.tenantId, patch('0', { mode: 'CALENDAR' }))).config_version).toBe('1');
    });
  });

  it('maps resource UNIQUE conflicts and rolls back unrelated settings/history', async () => {
    await withTenantAdminFixture(async (d) => {
      await d.create.execute(await d.key(), completeTenant); const other = await d.create.execute(await d.key(), partialTenant);
      await expect(d.mutate.patch(other.tenantId, patch('0', { display_name: 'Not committed', agent_ref: 'fixture-agent', agent_profile_ref: 'local' }))).rejects.toThrow('RESOURCE_IN_USE');
      expect((await d.client.query('SELECT display_name,config_version FROM tenant_config WHERE tenant_id=$1', [other.tenantId])).rows).toEqual([{ display_name: 'Fixture workshop', config_version: '0' }]);
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='CONFIG_CHANGED'")).rows).toEqual([{ n: 0 }]);
    });
  });

  it('replaces services atomically, keeps omitted IDs disabled, and rejects foreign/unknown/duplicate IDs', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      const first = await d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '0', services: [service()] });
      const original = first.services[0]!; expect(first.config_version).toBe('1'); expect(original.duration_minutes).toBe(45);
      const next = await d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '1', services: [service(null, 'Fixture complex')] });
      expect(next.config_version).toBe('2'); expect(next.services).toHaveLength(2);
      expect(next.services.find((value) => value.id === original.id)?.enabled).toBe(false);
      const again = await d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '2', services: next.services.filter((value) => value.enabled) });
      expect(again).toEqual(next);
      await expect(d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '2', services: [service(randomUUID())] })).rejects.toThrow('SERVICE_NOT_FOUND');
      const other = await d.create.execute(await d.key(), partialTenant);
      await expect(d.mutate.replaceServices(other.tenantId, { expected_config_version: '0', services: [service(original.id)] })).rejects.toThrow('SERVICE_NOT_FOUND');
      await expect(d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '2', services: [service(original.id), service(original.id)] })).rejects.toThrow('INVALID_REQUEST');
      expect((await new PgTenantViewRepository(d.fixture.createPool()).read(tenant.tenantId)).services).toHaveLength(2);
    });
  });

  it('enforces 200 total stored services including disabled rows, under the tenant lock', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      const first = await d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '0', services: Array.from({ length: 200 }, () => service()) });
      expect(first.services).toHaveLength(200);
      await d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '1', services: [] });
      await expect(d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '2', services: [service()] })).rejects.toMatchObject({ code: 'INVALID_REQUEST', invalidFields: [{ field: 'services', code: 'OUT_OF_RANGE' }] });
      expect((await d.client.query('SELECT count(*)::int AS n FROM services')).rows).toEqual([{ n: 200 }]);
      expect((await d.client.query('SELECT config_version FROM tenant_config')).rows).toEqual([{ config_version: '2' }]);
    });
  });

  it('canonicalizes breaks/24:00/sorted exceptions, and does not bump version for a normalized schedule no-op', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      const request = { ...schedule('0'), schedule: { schema_version: 1, weekly: { ...weekly(), '1': [{ start: '13:00', end: '17:00' }, { start: '08:00', end: '10:00' }, { start: '10:00', end: '12:00' }], '7': [{ start: '22:00', end: '24:00' }] },
        exceptions: [{ date: '2027-12-25', intervals: [] }, { date: '2027-01-01', intervals: [] }] } };
      const first = await d.mutate.replaceSchedule(tenant.tenantId, request); expect(first.config_version).toBe('1');
      expect(first.config.schedule.weekly['1']).toEqual([{ start: '08:00', end: '12:00' }, { start: '13:00', end: '17:00' }]);
      expect((await d.mutate.replaceSchedule(tenant.tenantId, { ...request, expected_config_version: '1' }))).toEqual(first);
      await expect(d.mutate.replaceSchedule(tenant.tenantId, { ...request, expected_config_version: '1', schedule: { ...request.schedule, weekly: { ...weekly(), '1': [{ start: '22:00', end: '02:00' }] } } })).rejects.toThrow('INVALID_REQUEST');
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='SCHEDULE_REPLACED'")).rows).toEqual([{ n: 1 }]);
    });
  });

  it('rolls back config/catalog/schedule/history on late SQL error and refuses version overflow', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      await d.client.query(`CREATE FUNCTION public.fail_configuration_action() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PII_SENTINEL'; END $$;
        CREATE TRIGGER fail_configuration_action BEFORE INSERT ON admin_actions FOR EACH ROW EXECUTE FUNCTION public.fail_configuration_action()`);
      await expect(d.mutate.patch(tenant.tenantId, patch('0', { display_name: 'Rollback' }))).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      await expect(d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '0', services: [service()] })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      await expect(d.mutate.replaceSchedule(tenant.tenantId, { ...schedule('0'), horizon_days: 15 })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect((await d.client.query('SELECT display_name,horizon_days,config_version FROM tenant_config')).rows).toEqual([{ display_name: 'Fixture workshop', horizon_days: 14, config_version: '0' }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM services')).rows).toEqual([{ n: 0 }]);
      await d.client.query('DROP TRIGGER fail_configuration_action ON admin_actions');
      await d.client.query('UPDATE tenant_config SET schedule=$1', [{ schema_version: 1, weekly: {}, exceptions: [] }]);
      await expect(d.mutate.patch(tenant.tenantId, patch('0', { display_name: 'Output failure rollback' }))).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect((await d.client.query('SELECT display_name,config_version FROM tenant_config')).rows).toEqual([{ display_name: 'Fixture workshop', config_version: '0' }]);
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='CONFIG_CHANGED'")).rows).toEqual([{ n: 0 }]);
      await d.client.query('UPDATE tenant_config SET config_version=9223372036854775807');
      await expect(d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '9223372036854775807', services: [service()] })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect((await d.client.query('SELECT count(*)::int AS n FROM services')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('rejects offboarded/erased/missing tenants without resurrecting configuration', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS time)
        UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      await expect(d.mutate.patch(tenant.tenantId, patch('0', { mode: 'CALENDAR' }))).rejects.toThrow('TENANT_NOT_SERVICEABLE');
      await expect(d.mutate.replaceServices(tenant.tenantId, { expected_config_version: '0', services: [] })).rejects.toThrow('TENANT_NOT_SERVICEABLE');
      await expect(d.mutate.replaceSchedule(tenant.tenantId, schedule('0'))).rejects.toThrow('TENANT_NOT_SERVICEABLE');
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp()-interval '16 days' AS time)
        UPDATE tenant_config SET offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      await expect(d.mutate.replaceSchedule(tenant.tenantId, schedule('0'))).rejects.toThrow('TENANT_NOT_FOUND');
      await expect(d.mutate.patch(randomUUID(), patch('0', { display_name: 'Not created' }))).rejects.toThrow('TENANT_NOT_FOUND');
    });
  });

  it('two worker processes with the same version commit one patch and one conflict', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN'); await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenant.tenantId]);
      const url = new URL(`postgresql://gloso_test@127.0.0.1:55487/${d.fixture.databaseName}`); url.searchParams.set('host', d.fixture.socketDirectory);
      const input = { command: 'PATCH', tenantId: tenant.tenantId, body: patch('0', { display_name: 'Concurrent fixture' }) };
      const commands = [0, 1].map(() => promisify(execFile)(process.execPath, ['--import', 'tsx', 'tests/helpers/tenant-admin-worker.ts'], {
        cwd: resolve(import.meta.dirname, '../..'), timeout: 20_000, env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock', LOCAL_DATABASE_URL: url.toString(), LOCAL_CONFIRM_DATABASE: d.fixture.databaseName, TEST_TENANT_INPUT: JSON.stringify(input) },
      }));
      const pending = Promise.allSettled(commands);
      try {
        let waiting = 0;
        for (let n = 0; n < 200; n += 1) {
          waiting = (await d.client.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.application_name='gloso_tenant_admin_worker' AND l.locktype='advisory' AND NOT l.granted`)).rows[0]!.n as number;
          if (waiting === 2) break; await delay(20);
        }
        expect(waiting).toBe(2);
      } finally { await blocker.query('COMMIT'); await pending; }
      const results = (await pending).map((value) => {
        if (value.status !== 'fulfilled') throw new Error('CONFIG_WORKER_FAILED');
        expect(value.value.stderr).toBe(''); return JSON.parse(value.value.stdout) as { code?: string; config_version?: string };
      });
      expect(results.filter((value) => value.code === 'CONFIG_VERSION_CONFLICT')).toHaveLength(1);
      expect((await d.client.query('SELECT config_version FROM tenant_config')).rows).toEqual([{ config_version: '1' }]);
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='CONFIG_CHANGED'")).rows).toEqual([{ n: 1 }]);
    });
  });

  it('does not retry unknown services COMMIT; stale retry cannot create a second generated service ID', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant); const pool = d.fixture.createPool(); let commits = 0;
      pool.on('connect', (client) => {
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        Object.defineProperty(client, 'query', { value: (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text;
          if (text.trim().toLowerCase() === 'commit') { commits += 1; return original(...args).then(() => { throw new Error('PII_SENTINEL'); }); }
          return original(...args);
        } });
      });
      const mutate = new MutateTenant(new PgTenantMutationRepository(pool), d.verifier, testProfiles);
      const request = { expected_config_version: '0', services: [service()] };
      await expect(mutate.replaceServices(tenant.tenantId, request)).rejects.toThrow('DEPENDENCY_UNAVAILABLE'); expect(commits).toBe(1);
      await expect(d.mutate.replaceServices(tenant.tenantId, request)).rejects.toThrow('CONFIG_VERSION_CONFLICT');
      expect((await new PgTenantViewRepository(d.fixture.createPool()).read(tenant.tenantId)).services).toHaveLength(1);
    });
  });
});

describe('configuration mutation HTTP composition', () => {
  it('supports PATCH/services/schedule with real version-CAS responses, safe validation and no implicit DELETE', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      const app = await adminHttpProcess(fixture, keyringConfig());
      try {
        await app.ready();
        const create = await fetch(`${app.url}/admin/tenants`, { method: 'POST', headers: { ...app.headers, 'Idempotency-Key': `${Math.floor(Date.now() / 1000)}:${randomUUID()}` }, body: JSON.stringify(partialTenant) });
        const { tenant_id: id } = await create.json() as { tenant_id: string };
        const send = (path: string, method: string, body: unknown) => fetch(`${app.url}/admin/tenants/${id}${path}`, { method, headers: app.headers, body: JSON.stringify(body) });
        const patched = await send('', 'PATCH', patch('0', { mode: 'CALENDAR', display_name: 'HTTP fixture' }));
        expect(patched.status).toBe(200); expect(await patched.json()).toMatchObject({ config_version: '1', config: { mode: 'CALENDAR', display_name: 'HTTP fixture' } });
        expect((await send('/services', 'PUT', { expected_config_version: '0', services: [service()] })).status).toBe(409);
        const services = await send('/services', 'PUT', { expected_config_version: '1', services: [service()] });
        expect(services.status).toBe(200); expect(await services.json()).toMatchObject({ config_version: '2', services: [{ name: 'Fixture service', duration_minutes: 45 }] });
        const scheduled = await send('/schedule', 'PUT', { ...schedule('2'), horizon_days: 15 });
        expect(scheduled.status).toBe(200); expect(await scheduled.json()).toMatchObject({ config_version: '3', config: { horizon_days: 15 } });
        const bad = await send('/services', 'PUT', { expected_config_version: '3', services: [{ ...service(), PII_SENTINEL: true }] });
        expect(bad.status).toBe(400); expect(await bad.json()).toEqual({ code: 'INVALID_REQUEST', invalid_fields: [{ field: '$', code: 'UNKNOWN_FIELDS' }] });
        const missing = await send('/services', 'PUT', { expected_config_version: '3', services: [service(randomUUID())] });
        expect(missing.status).toBe(404); expect(await missing.json()).toEqual({ code: 'SERVICE_NOT_FOUND' });
        const forbidden = await fetch(`${app.url}/admin/tenants/${id}`, { method: 'DELETE', headers: app.headers });
        expect(forbidden.status).toBe(405); expect(forbidden.headers.get('allow')).toBe('GET, PATCH');
      } finally { expect(await app.stop()).toBe(0); app.assertSafeLogs(); }
    });
  });
});
