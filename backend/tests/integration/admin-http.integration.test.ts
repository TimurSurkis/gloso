import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { PgTenantViewRepository } from '../../src/infrastructure/database/tenant-view-repository.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';
import { withTenantAdminFixture, completeTenant } from '../helpers/tenant-admin-fixtures.js';
import { keyringConfig } from '../helpers/keyring.js';
import { adminHttpProcess, localAdminTenant } from '../helpers/admin-http-process.js';

describe('Admin read projection on isolated PostgreSQL', () => {
  it('returns only allowed configuration/catalog including disabled services, without mutating history or usage', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      await d.client.query(`INSERT INTO services (id,tenant_id,name,duration_minutes,enabled) VALUES ($1,$2,'Fixture service',45,false)`, [randomUUID(), created.tenantId]);
      const repository = new PgTenantViewRepository(d.fixture.createPool());
      const view = await repository.read(created.tenantId);
      expect(Object.keys(view).sort()).toEqual(['tenant_id', 'config_version', 'lifecycle', 'config', 'services', 'created_at', 'updated_at', 'offboarded_at', 'erase_after'].sort());
      expect(view.config).toMatchObject({ display_name: 'Fixture workshop', admission_paused: false, timezone: 'Europe/Warsaw' });
      expect(view.services).toHaveLength(1); expect(view.services[0]).toMatchObject({ name: 'Fixture service', duration_minutes: 45, enabled: false });
      const serialized = JSON.stringify(view);
      for (const field of ['used_minutes', 'audit_id', 'admission_key', 'owner_token', 'call_id', 'ciphertext']) expect(serialized).not.toContain(field);
      expect((await d.client.query('SELECT count(*)::int AS n FROM admin_actions')).rows).toEqual([{ n: 1 }]);
      await expect(repository.read(randomUUID())).rejects.toThrow('TENANT_NOT_FOUND');
    });
  });
  it('reads OFFBOARDING only until erasure and fails closed on non-contract persisted JSON', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant); const repository = new PgTenantViewRepository(d.fixture.createPool());
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS time)
        UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      expect((await repository.read(created.tenantId)).lifecycle).toBe('OFFBOARDING');
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp()-interval '16 days' AS time)
        UPDATE tenant_config SET offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      await expect(repository.read(created.tenantId)).rejects.toThrow('TENANT_NOT_FOUND');
      await expect(d.client.query("UPDATE tenant_config SET lifecycle='CONFIGURED',offboarded_at=NULL,erase_after=NULL,schedule=$1", [{ schema_version: 1, weekly: {}, exceptions: [], note: 'PII_SENTINEL' }])).rejects.toMatchObject({ code: '23514' });
      // Top-level CHECK rejects additional fields; a structurally allowed but
      // semantically incomplete schedule must still never become an Admin view.
      await d.client.query("UPDATE tenant_config SET lifecycle='CONFIGURED',offboarded_at=NULL,erase_after=NULL,schedule=$1", [{ schema_version: 1, weekly: {}, exceptions: [] }]);
      const error = await repository.read(created.tenantId).catch((e: unknown) => e);
      expect(error).toMatchObject({ message: 'DEPENDENCY_UNAVAILABLE' }); expect(error).not.toHaveProperty('cause');
      await d.client.query('UPDATE tenant_config SET schedule=$1,allowed_contact_countries=$2',
        [{ schema_version: 1, weekly: { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] }, exceptions: [] }, ['XX']]);
      await expect(repository.read(created.tenantId)).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      await d.client.query("UPDATE tenant_config SET allowed_contact_countries=NULL,employee_phone='+481234'");
      await expect(repository.read(created.tenantId)).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
    });
  });
});

describe('Admin read expiry after lock waits', () => {
  it('rechecks config erasure instead of using transaction-start time', async () => {
    await withTenantAdminFixture(async (d) => {
      const created = await d.create.execute(await d.key(), completeTenant);
      await d.client.query(`WITH deadline AS MATERIALIZED (SELECT clock_timestamp()+interval '2 seconds' AS time)
        UPDATE tenant_config SET lifecycle='OFFBOARDING',erase_after=time,offboarded_at=time-interval '336 hours' FROM deadline`);
      const pool = d.fixture.createPool(); pool.options.application_name = 'gloso_admin_read_wait';
      const repository = new PgTenantViewRepository(pool);
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [created.tenantId]);
      const pending = Promise.allSettled([repository.read(created.tenantId)]);
      try {
        let waiting = false;
        for (let n = 0; n < 100; n += 1) {
          const result = await d.client.query(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING(pid)
            WHERE a.application_name='gloso_admin_read_wait' AND l.locktype='advisory' AND NOT l.granted`);
          if (result.rowCount !== 0) { waiting = true; break; } await delay(10);
        }
        expect(waiting).toBe(true); await d.client.query('SELECT pg_sleep(2.1)');
      } finally { await blocker.query('ROLLBACK'); await pending; }
      const result = (await pending)[0]!;
      expect(result.status === 'rejected' ? result.reason : null).toMatchObject({ code: 'TENANT_NOT_FOUND' });
    });
  });
});

describe('actual opt-in HTTP process, never real providers', () => {
  it('creates/reads/replays/activates/pauses/resumes across restart and other Admin routes absent', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      const keys = keyringConfig(); let app = await adminHttpProcess(fixture, keys);
      try {
        await app.ready();
        expect((await fetch(`${app.url}/admin/tenants`)).status).toBe(401);
        const key = `${Math.floor(Date.now() / 1000)}:${randomUUID()}`;
        const create = () => fetch(`${app.url}/admin/tenants`, { method: 'POST', headers: { ...app.headers, 'Idempotency-Key': key }, body: JSON.stringify(localAdminTenant) });
        const created = await create(); expect(created.status).toBe(201);
        const tenant = (await created.json()) as { tenant_id: string };
        const read = await fetch(`${app.url}/admin/tenants/${tenant.tenant_id}`, { headers: { ...app.headers, 'If-None-Match': '*' } });
        expect(read.status).toBe(200); expect(read.headers.get('cache-control')).toBe('no-store');
        expect(await read.json()).toMatchObject({ tenant_id: tenant.tenant_id, config_version: '0', config: { display_name: localAdminTenant.display_name }, services: [] });
        const activate = (version: string) => fetch(`${app.url}/admin/tenants/${tenant.tenant_id}/pilot/activate`, { method: 'POST', headers: app.headers, body: JSON.stringify({ expected_config_version: version }) });
        const activated = await activate('0'); expect(activated.status).toBe(200); expect(await activated.json()).toMatchObject({ status: 'ACTIVATED', config_version: '0', pilot: { minutes_limit: 40, used_minutes: '0' } });
        const pause = async (version: string, paused: boolean) => fetch(`${app.url}/admin/tenants/${tenant.tenant_id}/admission`, { method: 'PUT', headers: app.headers, body: JSON.stringify({ expected_config_version: version, paused }) });
        expect(await (await pause('0', true)).json()).toMatchObject({ config_version: '1', paused: true });
        expect((await pause('0', false)).status).toBe(409);
        expect(await (await activate('0')).json()).toMatchObject({ status: 'ALREADY_ACTIVATED', config_version: '1' });
        expect(await (await pause('1', false)).json()).toMatchObject({ config_version: '2', paused: false });
        // status is connected; no dispatch-capable adapter in mock composition => no fake allowed=true/snapshot, 503
        expect((await fetch(`${app.url}/admin/tenants/${tenant.tenant_id}/status`, { headers: app.headers })).status).toBe(503);
        // HTTP Tools (Option A) are mounted; Admin token is not Tools transport => 401, not 404.
        expect((await fetch(`${app.url}/tools/bookings`, { method: 'POST', headers: app.headers, body: '{}' })).status).toBe(401);
        expect(await app.stop()).toBe(0); app.assertSafeLogs();
        app = await adminHttpProcess(fixture, keys); await app.ready();
        const replay = await create(); expect(replay.status).toBe(200); expect(await replay.json()).toEqual({ status: 'CREATE_REPLAY', tenant_id: tenant.tenant_id });
        expect(await (await activate('0')).json()).toMatchObject({ status: 'ALREADY_ACTIVATED', config_version: '2' });
        expect((await client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 1 }]);
        expect((await client.query('SELECT action FROM admin_actions ORDER BY occurred_at')).rows).toEqual([{ action: 'TENANT_CREATED' }, { action: 'PILOT_ACTIVATED' }, { action: 'ADMISSION_PAUSED' }, { action: 'ADMISSION_RESUMED' }]);
        expect((await client.query('SELECT count(*)::int AS n FROM call_sessions')).rows).toEqual([{ n: 0 }]);
        expect((await client.query('SELECT count(*)::int AS n FROM operations')).rows).toEqual([{ n: 0 }]);
      } finally { expect(await app.stop()).toBe(0); app.assertSafeLogs(); }
    });
  });
  it('returns safe validation/resource errors without a draft and closes the process on Admin pool DB loss', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      const app = await adminHttpProcess(fixture, keyringConfig());
      try {
        await app.ready(); const key = `${Math.floor(Date.now() / 1000)}:${randomUUID()}`;
        const create = (body: string) => fetch(`${app.url}/admin/tenants`, { method: 'POST', headers: { ...app.headers, 'Idempotency-Key': key }, body });
        const invalid = await create('{"display_name":"Fixture","mode":"RELAY","PII_SENTINEL":"secret"}');
        expect(invalid.status).toBe(400); expect(await invalid.json()).toEqual({ code: 'INVALID_REQUEST', invalid_fields: [{ field: '$', code: 'UNKNOWN_FIELDS' }] });
        for (const key of ['__proto__', 'constructor', 'toString']) {
          const invalid = await create(`{"display_name":"Fixture","mode":"RELAY","${key}":{"PII_SENTINEL":true}}`);
          expect(invalid.status).toBe(400); expect(await invalid.text()).not.toContain('PII_SENTINEL');
        }
        const unverified = await create(JSON.stringify({ ...localAdminTenant, agent_ref: 'mock-agent-not-listed' }));
        expect(unverified.status).toBe(409); expect(await unverified.json()).toEqual({ code: 'RESOURCE_NOT_VERIFIED' });
        expect((await client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 0 }]);
        expect((await create(JSON.stringify({ display_name: 'Fixture', mode: 'RELAY' }))).status).toBe(201);
        await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='gloso_local_admin' AND pid<>pg_backend_pid()");
        expect(await app.exited).toBe(1); app.assertSafeLogs();
      } finally { await app.stop(); }
    });
  });
});
