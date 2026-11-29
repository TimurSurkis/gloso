import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { CreateTenant, tenantCreateKey } from '../../src/modules/tenants/application/create-tenant.js';
import { ManagePilot } from '../../src/modules/access/application/manage-pilot.js';
import { PgPilotAdministrationRepository } from '../../src/infrastructure/database/pilot-administration-repository.js';
import { PgTenantCreationRepository } from '../../src/infrastructure/database/tenant-creation-repository.js';
import { WarsawPilotCalendar } from '../../src/infrastructure/warsaw-pilot.js';
import { cleanupExpiredData } from '../../src/infrastructure/database/retention.js';
import { withTenantAdminFixture, partialTenant, completeTenant, testProfiles } from '../helpers/tenant-admin-fixtures.js';
import type { TemporaryDatabase } from '../helpers/temporary-postgres.js';

function worker(fixture: TemporaryDatabase, input: unknown) {
  const url = new URL(`postgresql://gloso_test@127.0.0.1:55487/${fixture.databaseName}`); url.searchParams.set('host', fixture.socketDirectory);
  return promisify(execFile)(process.execPath, ['--import', 'tsx', 'tests/helpers/tenant-admin-worker.ts'], {
    cwd: resolve(import.meta.dirname, '../..'), timeout: 20_000,
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock', LOCAL_DATABASE_URL: url.toString(),
      LOCAL_CONFIRM_DATABASE: fixture.databaseName, TEST_TENANT_INPUT: JSON.stringify(input) },
  });
}

describe('internal tenant create/pilot/pause transactions, not HTTP/provider acceptance', () => {
  it('creates a new UUID/config/default gates/usage/ledger/history in one commit without pilot activation', async () => {
    await withTenantAdminFixture(async (d) => {
      const key = await d.key(); const created = await d.create.execute(key, { ...partialTenant, mode: 'CALENDAR' });
      expect(created.status).toBe('CREATED'); expect(created.tenantId).toMatch(/^[0-9a-f-]{36}$/);
      expect((await d.client.query('SELECT lifecycle,config_version,admission_paused,timezone,max_ai_seconds,minimum_lead_minutes,horizon_days,slot_step_minutes,buffer_minutes,close_on_public_holidays,schedule FROM tenant_config')).rows)
        .toEqual([{ lifecycle: 'CONFIGURED', config_version: '0', admission_paused: false, timezone: 'Europe/Warsaw', max_ai_seconds: 180,
          minimum_lead_minutes: 60, horizon_days: 14, slot_step_minutes: 30, buffer_minutes: 0, close_on_public_holidays: true,
          schedule: { schema_version: 1, weekly: { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] }, exceptions: [] } }]);
      expect((await d.client.query('SELECT activated_at,ends_at,used_minutes,minutes_limit FROM pilot_usage')).rows)
        .toEqual([{ activated_at: null, ends_at: null, used_minutes: '0', minutes_limit: 40 }]);
      expect((await d.client.query('SELECT state FROM call_gates UNION ALL SELECT state FROM booking_gates')).rows).toEqual([{ state: 'IDLE' }, { state: 'IDLE' }]);
      expect((await d.client.query('SELECT action FROM admin_actions')).rows).toEqual([{ action: 'TENANT_CREATED' }]);
      const ledger = (await d.client.query('SELECT key_digest,tenant_id,state,expires_at-first_seen_at AS ttl FROM tenant_create_keys')).rows[0]!;
      expect(ledger.key_digest).toEqual(Buffer.from(tenantCreateKey(key).digest)); expect(ledger.tenant_id).toBe(created.tenantId);
      expect(ledger.state).toBe('CREATED'); expect(ledger.ttl.days).toBe(7);
      expect((await d.client.query('SELECT count(*)::int AS n FROM services')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('returns only original identity for valid changed replay, without verifier, locks, TTL refresh or settings mutation', async () => {
    await withTenantAdminFixture(async (d) => {
      const key = await d.key(); const created = await d.create.execute(key, partialTenant);
      const config = (await d.client.query('SELECT * FROM tenant_config')).rows;
      const ledger = (await d.client.query('SELECT * FROM tenant_create_keys')).rows;
      const verify = vi.fn(async () => { throw new Error('PII_SENTINEL'); });
      const replay = new CreateTenant(d.repository, { verify }, testProfiles);
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [created.tenantId]);
      try { expect(await replay.execute(key, completeTenant)).toEqual({ status: 'CREATE_REPLAY', tenantId: created.tenantId }); }
      finally { await blocker.query('ROLLBACK'); }
      expect(verify).not.toHaveBeenCalled();
      expect((await d.client.query('SELECT * FROM tenant_config')).rows).toEqual(config);
      expect((await d.client.query('SELECT * FROM tenant_create_keys')).rows).toEqual(ledger);
      expect((await d.client.query('SELECT count(*)::int AS n FROM admin_actions')).rows).toEqual([{ n: 1 }]);
      await expect(replay.execute(key, { ...partialTenant, secret: 'PII_SENTINEL' })).rejects.toThrow('INVALID_REQUEST');
    });
  });

  it('checks DB freshness before verification, but honors live old replay and RETIRED tombstones without resurrection', async () => {
    await withTenantAdminFixture(async (d) => {
      const verify = vi.fn(d.verifier.verify); const useCase = new CreateTenant(d.repository, { verify }, testProfiles);
      await expect(useCase.execute(await d.key(-301), completeTenant)).rejects.toThrow('IDEMPOTENCY_WINDOW_EXPIRED');
      await expect(useCase.execute(await d.key(31), completeTenant)).rejects.toThrow('IDEMPOTENCY_WINDOW_EXPIRED');
      expect(verify).not.toHaveBeenCalled();
      const key = await d.key(-600); const digest = Buffer.from(tenantCreateKey(key).digest); const tenant = randomUUID();
      await d.client.query('INSERT INTO tenants VALUES ($1)', [tenant]);
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS time)
        INSERT INTO tenant_create_keys (key_digest,tenant_id,state,first_seen_at,expires_at)
        SELECT $1,$2,'CREATED',time,time+interval '168 hours' FROM instant`, [digest, tenant]);
      expect(await useCase.execute(key, partialTenant)).toEqual({ status: 'CREATE_REPLAY', tenantId: tenant });
      await d.client.query("UPDATE tenant_create_keys SET state='RETIRED',tenant_id=NULL");
      await d.client.query('DELETE FROM tenants WHERE id=$1', [tenant]);
      const before = (await d.client.query('SELECT * FROM tenant_create_keys')).rows;
      await expect(useCase.execute(key, partialTenant)).rejects.toThrow('IDEMPOTENCY_KEY_CONSUMED');
      expect((await d.client.query('SELECT * FROM tenant_create_keys')).rows).toEqual(before);
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp()-interval '8 days' AS time)
        UPDATE tenant_create_keys SET first_seen_at=time,expires_at=time+interval '168 hours' FROM instant`);
      await cleanupExpiredData(d.client);
      await expect(useCase.execute(key, partialTenant)).rejects.toThrow('IDEMPOTENCY_WINDOW_EXPIRED');
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('verifies resources outside all SQL locks and rechecks key freshness after verification', async () => {
    await withTenantAdminFixture(async (d) => {
      const verify = vi.fn(async (resource: Parameters<typeof d.verifier.verify>[0]) => {
        expect((await d.client.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()
          AND pid<>pg_backend_pid() AND xact_start IS NOT NULL`)).rows[0]!.n).toBe(0);
        return { status: 'VERIFIED_FOR_ASSIGNMENT' as const, resource };
      });
      const useCase = new CreateTenant(d.repository, { verify }, testProfiles);
      const created = await useCase.execute(await d.key(), completeTenant); expect(created.status).toBe('CREATED');
      expect(verify).toHaveBeenCalledTimes(2);
      // Model elapsed verification by an already old normalized key at commit.
      await expect(d.repository.create(tenantCreateKey(await d.key(-301)), { displayName: 'Fixture', mode: 'RELAY', voicePhone: null,
        voiceProfileRef: null, agentRef: null, agentProfileRef: null, calendarRef: null, calendarProfileRef: null,
        employeePhone: null, smsProfileRef: null, maxAiSeconds: 180, allowedContactCountries: null })).rejects.toThrow('IDEMPOTENCY_WINDOW_EXPIRED');
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 1 }]);
    });
  });

  it('two processes collide on a create key only after both drafts exist, then return one CREATED/CREATE_REPLAY', async () => {
    await withTenantAdminFixture(async (d) => {
      await d.client.query(`CREATE FUNCTION public.test_create_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(81817,1); RETURN NEW; END $$;
        CREATE TRIGGER test_create_barrier BEFORE INSERT ON admin_actions FOR EACH ROW EXECUTE FUNCTION public.test_create_barrier()`);
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN'); await blocker.query('SELECT pg_advisory_xact_lock(81817,1)');
      const input = { command: 'CREATE', key: await d.key(), body: partialTenant };
      const pending = Promise.allSettled([worker(d.fixture, input), worker(d.fixture, input)]);
      try {
        let waiting = 0;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          waiting = (await d.client.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING(pid)
            WHERE a.application_name='gloso_tenant_admin_worker' AND l.locktype='advisory' AND NOT l.granted`)).rows[0]!.n as number;
          if (waiting === 2) break; await delay(20);
        }
        expect(waiting).toBe(2);
      } finally { await blocker.query('COMMIT'); await pending; }
      const results = (await pending).map((result) => {
        if (result.status !== 'fulfilled') throw new Error('TENANT_WORKER_TEST_FAILED');
        expect(result.value.stderr).toBe(''); return JSON.parse(result.value.stdout) as { status: string; tenantId: string };
      });
      expect(results.map((r) => r.status).sort()).toEqual(['CREATED', 'CREATE_REPLAY']);
      expect(results[0]!.tenantId).toBe(results[1]!.tenantId);
      for (const table of ['tenants', 'tenant_config', 'pilot_usage', 'call_gates', 'booking_gates', 'admin_actions', 'tenant_create_keys']) {
        expect((await d.client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 1 }]);
      }
    });
  });

  it('resolves same-key resource UNIQUE loser as replay, but different keys cannot rebind a resource', async () => {
    await withTenantAdminFixture(async (d) => {
      d.pool.options.application_name = 'gloso_binding_race';
      await d.client.query(`CREATE FUNCTION public.test_binding_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(81817,2); RETURN NEW; END $$;
        CREATE TRIGGER test_binding_barrier BEFORE INSERT ON tenant_config FOR EACH ROW EXECUTE FUNCTION public.test_binding_barrier()`);
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN'); await blocker.query('SELECT pg_advisory_xact_lock(81817,2)');
      const key = await d.key(); const pending = Promise.allSettled([d.create.execute(key, completeTenant), d.create.execute(key, completeTenant)]);
      try {
        let waiting = 0;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          waiting = (await d.client.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING(pid)
            WHERE a.application_name='gloso_binding_race' AND l.locktype='advisory' AND NOT l.granted`)).rows[0]!.n as number;
          if (waiting === 2) break; await delay(20);
        }
        expect(waiting).toBe(2); // Both key lookups missed before either binding INSERT.
      } finally { await blocker.query('COMMIT'); await pending; }
      const values = (await pending).map((result) => { if (result.status !== 'fulfilled') throw new Error('BINDING_RACE_FAILED'); return result.value; });
      expect(values.map((v) => v.status).sort()).toEqual(['CREATED', 'CREATE_REPLAY']); expect(values[0]!.tenantId).toBe(values[1]!.tenantId);
      await expect(d.create.execute(await d.key(), completeTenant)).rejects.toThrow('RESOURCE_IN_USE');
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 1 }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenant_create_keys')).rows).toEqual([{ n: 1 }]);
    });
  });

  it('rolls back every draft/history row on failure and never leaks raw SQL errors', async () => {
    await withTenantAdminFixture(async (d) => {
      await d.client.query(`CREATE FUNCTION public.fail_create_key() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PII_SENTINEL'; END $$;
        CREATE TRIGGER fail_create_key BEFORE INSERT ON tenant_create_keys FOR EACH ROW EXECUTE FUNCTION public.fail_create_key()`);
      const key = await d.key(); const error = await d.create.execute(key, completeTenant).catch((e: unknown) => e);
      expect(error).toMatchObject({ message: 'DEPENDENCY_UNAVAILABLE' }); expect(error).not.toHaveProperty('cause');
      for (const table of ['tenants', 'tenant_config', 'pilot_usage', 'call_gates', 'booking_gates', 'admin_actions', 'tenant_create_keys']) {
        expect((await d.client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 0 }]);
      }
      await d.client.query('DROP TRIGGER fail_create_key ON tenant_create_keys');
      expect((await d.create.execute(key, completeTenant)).status).toBe('CREATED');
    });
  });

  it('activates once, keeps configuration version/current balance/recovery flags and allows stale activation replay', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      const activated = await d.manage.activate(created.tenantId, { expected_config_version: '0' });
      expect(activated).toMatchObject({ status: 'ACTIVATED', configVersion: '0', pilot: { usedMinutes: '0', minutesLimit: 40, usageUnresolved: false } });
      expect(activated.pilot.endsAt).toEqual(new WarsawPilotCalendar().endAfter14Days(activated.pilot.activatedAt));
      await d.client.query('UPDATE pilot_usage SET used_minutes=42,usage_recovery_required=true,expiry_alert_recorded=true,minutes_alert_recorded=true');
      await d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true });
      // Even incomplete config after first activation does not create a new pilot.
      await d.client.query('UPDATE tenant_config SET employee_phone=NULL');
      const replay = await d.manage.activate(created.tenantId, { expected_config_version: '0' });
      expect(replay).toMatchObject({ status: 'ALREADY_ACTIVATED', configVersion: '1', pilot: { usedMinutes: '42', usageUnresolved: true } });
      expect(replay.pilot.activatedAt).toEqual(activated.pilot.activatedAt); expect(replay.pilot.endsAt).toEqual(activated.pilot.endsAt);
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='PILOT_ACTIVATED'")).rows).toEqual([{ n: 1 }]);
      expect((await d.client.query('SELECT expiry_alert_recorded,minutes_alert_recorded FROM pilot_usage')).rows)
        .toEqual([{ expiry_alert_recorded: true, minutes_alert_recorded: true }]);
    });
  });

  it('does not activate incomplete Calendar/Relay, stale or offboarded/erased/missing tenant', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), partialTenant);
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '1' })).rejects.toMatchObject({ code: 'CONFIG_VERSION_CONFLICT', configVersion: '0' });
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('CONFIGURATION_INCOMPLETE');
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS time)
        UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('TENANT_NOT_SERVICEABLE');
      await expect(d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true })).rejects.toThrow('TENANT_NOT_SERVICEABLE');
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp()-interval '16 days' AS time)
        UPDATE tenant_config SET offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('TENANT_NOT_FOUND');
      await expect(d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true })).rejects.toThrow('TENANT_NOT_FOUND');
      await cleanupExpiredData(d.client);
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('TENANT_NOT_FOUND');
      await expect(d.manage.activate(randomUUID(), { expected_config_version: '0' })).rejects.toThrow('TENANT_NOT_FOUND');
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenant_config')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('two processes waiting on tenant lock activate once without incrementing config version', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [created.tenantId]);
      const input = { command: 'ACTIVATE', tenantId: created.tenantId, body: { expected_config_version: '0' } };
      const pending = Promise.allSettled([worker(d.fixture, input), worker(d.fixture, input)]);
      try {
        let waiting = 0;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          waiting = (await d.client.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING(pid)
            WHERE a.application_name='gloso_tenant_admin_worker' AND l.locktype='advisory' AND NOT l.granted`)).rows[0]!.n as number;
          if (waiting === 2) break; await delay(20);
        }
        expect(waiting).toBe(2);
      } finally { await blocker.query('COMMIT'); await pending; }
      const results = (await pending).map((result) => {
        if (result.status !== 'fulfilled') throw new Error('PILOT_WORKER_TEST_FAILED');
        expect(result.value.stderr).toBe(''); return JSON.parse(result.value.stdout) as { status: string; pilot: unknown };
      });
      expect(results.map((r) => r.status).sort()).toEqual(['ACTIVATED', 'ALREADY_ACTIVATED']); expect(results[0]!.pilot).toEqual(results[1]!.pilot);
      expect((await d.client.query('SELECT config_version FROM tenant_config')).rows).toEqual([{ config_version: '0' }]);
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='PILOT_ACTIVATED'")).rows).toEqual([{ n: 1 }]);
    });
  });

  it('pause/resume changes only future admission state and version/history, not pilot/gates or current AI', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant); await d.manage.activate(created.tenantId, { expected_config_version: '0' });
      await d.client.query("UPDATE booking_gates SET state='RECOVERY_REQUIRED',owner_version=4,recovery_alert_recorded=true");
      const usage = (await d.client.query('SELECT * FROM pilot_usage')).rows;
      const gates = (await d.client.query('SELECT * FROM booking_gates')).rows;
      expect(await d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true })).toEqual({ tenantId: created.tenantId, configVersion: '1', paused: true });
      await expect(d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true })).rejects.toThrow('CONFIG_VERSION_CONFLICT');
      expect(await d.manage.setPaused(created.tenantId, { expected_config_version: '1', paused: true })).toMatchObject({ configVersion: '1' });
      expect(await d.manage.setPaused(created.tenantId, { expected_config_version: '1', paused: false })).toMatchObject({ configVersion: '2', paused: false });
      expect((await d.client.query('SELECT * FROM pilot_usage')).rows).toEqual(usage); expect((await d.client.query('SELECT * FROM booking_gates')).rows).toEqual(gates);
      expect((await d.client.query('SELECT action FROM admin_actions ORDER BY occurred_at')).rows)
        .toEqual([{ action: 'TENANT_CREATED' }, { action: 'PILOT_ACTIVATED' }, { action: 'ADMISSION_PAUSED' }, { action: 'ADMISSION_RESUMED' }]);
    });
  });

  it('rolls back activation/pause on history failure; version overflow does not wrap/reset state', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      await d.client.query(`CREATE FUNCTION public.fail_admin_action() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PII_SENTINEL'; END $$;
        CREATE TRIGGER fail_admin_action BEFORE INSERT ON admin_actions FOR EACH ROW EXECUTE FUNCTION public.fail_admin_action()`);
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect((await d.client.query('SELECT activated_at FROM pilot_usage')).rows).toEqual([{ activated_at: null }]);
      await expect(d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect((await d.client.query('SELECT admission_paused,config_version FROM tenant_config')).rows).toEqual([{ admission_paused: false, config_version: '0' }]);
      await d.client.query('DROP TRIGGER fail_admin_action ON admin_actions');
      await d.client.query('UPDATE tenant_config SET config_version=9223372036854775807');
      await expect(d.manage.setPaused(created.tenantId, { expected_config_version: '9223372036854775807', paused: true })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect((await d.client.query('SELECT admission_paused,config_version FROM tenant_config')).rows)
        .toEqual([{ admission_paused: false, config_version: '9223372036854775807' }]);
    });
  });

  it('does not retry an unknown create COMMIT; explicit replay observes the committed identity', async () => {
    await withTenantAdminFixture(async (d) => {
      const pool = d.fixture.createPool(); let commits = 0;
      pool.on('connect', (client) => {
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        Object.defineProperty(client, 'query', { value: (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text;
          if (text.trim().toLowerCase() === 'commit') { commits += 1; return original(...args).then(() => { throw new Error('PII_SENTINEL'); }); }
          return original(...args);
        } });
      });
      const useCase = new CreateTenant(new PgTenantCreationRepository(pool), d.verifier, testProfiles); const key = await d.key();
      await expect(useCase.execute(key, partialTenant)).rejects.toThrow('DEPENDENCY_UNAVAILABLE'); expect(commits).toBe(1);
      const result = await d.create.execute(key, partialTenant); expect(result.status).toBe('CREATE_REPLAY');
      expect((await d.client.query('SELECT id FROM tenants')).rows).toEqual([{ id: result.tenantId }]);
    });
  });

  it('fails closed and atomically on unavailable local pilot calendar, before recording activation', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      const manage = new ManagePilot(new PgPilotAdministrationRepository(d.fixture.createPool(), {
        endAfter14Days: () => { throw new Error('PII_SENTINEL'); },
      }));
      const error = await manage.activate(created.tenantId, { expected_config_version: '0' }).catch((e: unknown) => e);
      expect(error).toMatchObject({ message: 'DEPENDENCY_UNAVAILABLE' }); expect(error).not.toHaveProperty('cause');
      expect((await d.client.query('SELECT activated_at,ends_at FROM pilot_usage')).rows).toEqual([{ activated_at: null, ends_at: null }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM admin_actions')).rows).toEqual([{ n: 1 }]);
    });
  });

  it('requires Calendar bindings for first activation but allows activation while manually paused', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), { ...completeTenant, mode: 'CALENDAR' });
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('CONFIGURATION_INCOMPLETE');
      // Fixture establishes a previously verified config; config PATCH/verifier
      // workflow is deliberately not claimed by this internal pilot test.
      await d.client.query("UPDATE tenant_config SET calendar_ref='fixture@example.invalid',calendar_profile_ref='local'");
      await d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true });
      expect(await d.manage.activate(created.tenantId, { expected_config_version: '1' })).toMatchObject({ status: 'ACTIVATED', configVersion: '1' });
      expect((await d.client.query('SELECT admission_paused FROM tenant_config')).rows).toEqual([{ admission_paused: true }]);
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS time)
        UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('TENANT_NOT_SERVICEABLE');
    });
  });

  it('two pause requests with one version commit exactly one change/history row', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), partialTenant);
      const results = await Promise.allSettled([d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true }),
        d.manage.setPaused(created.tenantId, { expected_config_version: '0', paused: true })]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected');
      expect(rejected?.status === 'rejected' ? rejected.reason : null).toMatchObject({ code: 'CONFIG_VERSION_CONFLICT', configVersion: '1' });
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='ADMISSION_PAUSED'")).rows).toEqual([{ n: 1 }]);
      expect((await d.client.query('SELECT config_version FROM tenant_config')).rows).toEqual([{ config_version: '1' }]);
    });
  });

  it('keeps shared employee/SMS configuration independent across tenants and blocks unverifiable assignment without a draft', async () => {
    await withTenantAdminFixture(async (d) => {
      const unavailable = new CreateTenant(d.repository, { verify: async () => ({ status: 'UNKNOWN' }) }, testProfiles);
      const key = await d.key();
      await expect(unavailable.execute(key, completeTenant)).rejects.toThrow('RESOURCE_NOT_VERIFIED');
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 0 }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenant_create_keys')).rows).toEqual([{ n: 0 }]);
      const first = await d.create.execute(key, { ...partialTenant, employee_phone: '+15005550006', sms_profile_ref: 'local' });
      const second = await d.create.execute(await d.key(), { ...partialTenant, employee_phone: '+15005550006', sms_profile_ref: 'local' });
      expect(first.tenantId).not.toBe(second.tenantId);
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenant_config')).rows).toEqual([{ n: 2 }]);
      await d.manage.setPaused(first.tenantId, { expected_config_version: '0', paused: true });
      expect((await d.client.query('SELECT admission_paused,config_version FROM tenant_config WHERE tenant_id=$1', [second.tenantId])).rows)
        .toEqual([{ admission_paused: false, config_version: '0' }]);
    });
  });

  it('does not retry a lost activation COMMIT response or grant a second pilot on explicit replay', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      const pool = d.fixture.createPool(); let commits = 0;
      pool.on('connect', (client) => {
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        Object.defineProperty(client, 'query', { value: (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text;
          if (text.trim().toLowerCase() === 'commit') { commits += 1; return original(...args).then(() => { throw new Error('PII_SENTINEL'); }); }
          return original(...args);
        } });
      });
      const manage = new ManagePilot(new PgPilotAdministrationRepository(pool, new WarsawPilotCalendar()));
      await expect(manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect(commits).toBe(1);
      expect(await d.manage.activate(created.tenantId, { expected_config_version: '0' })).toMatchObject({ status: 'ALREADY_ACTIVATED' });
      expect((await d.client.query("SELECT count(*)::int AS n FROM admin_actions WHERE action='PILOT_ACTIVATED'")).rows).toEqual([{ n: 1 }]);
    });
  });

  it('does not serialize non-finite persisted pilot timestamps as a successful activation replay', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      await d.client.query("UPDATE pilot_usage SET activated_at='-infinity',ends_at='infinity'");
      await expect(d.manage.activate(created.tenantId, { expected_config_version: '0' })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      expect((await d.client.query('SELECT count(*)::int AS n FROM admin_actions')).rows).toEqual([{ n: 1 }]);
    });
  });
});
