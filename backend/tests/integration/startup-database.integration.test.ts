import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadMigrations, runMigrations } from '../../src/infrastructure/database/migrations.js';
import { verifyDatabaseSchema } from '../../src/infrastructure/database/verify-schema.js';
import { databaseStartupChecks } from '../../src/infrastructure/database/startup-checks.js';
import { StartupCoordinator } from '../../src/shared/application/startup.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';

describe('real database-side startup checks, without auto-migration or audit decoding', () => {
  it('rejects an unmigrated database without creating tables/schema', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      const startup = new StartupCoordinator();
      await expect(startup.prepareDatabase(databaseStartupChecks(client))).rejects.toThrow(/^STARTUP_FAILED$/);
      expect(startup.isReady()).toBe(false);
      expect((await client.query("SELECT to_regnamespace('drizzle') AS schema")).rows).toEqual([{ schema: null }]);
    });
  });

  it('passes database/schema checks and actual cleanup in order on a migrated DB', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      await runMigrations(client);
      // A valid-shaped but intentionally unauthentic expired ciphertext must
      // be deleted without keys/decrypt; it must never become a new audit.
      const tenant = randomUUID();
      await client.query('INSERT INTO tenants VALUES ($1)', [tenant]);
      await client.query(`INSERT INTO audit_logs (audit_id,tenant_id,hour_start,expires_at,format_version,key_id,nonce,ciphertext,auth_tag)
        VALUES ($1,$2,'2000-01-01','2000-01-31',1,'fixture',$3,$4,$5)`, [randomUUID(), tenant, randomBytes(12), randomBytes(6), randomBytes(16)]);
      const startup = new StartupCoordinator();
      await startup.prepareDatabase(databaseStartupChecks(client));
      expect(startup.isDatabasePrepared()).toBe(true);
      expect(startup.isReady()).toBe(false); // Database checks cannot stand in for keys.
      expect((await client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
      expect((await client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 0 }]);
      expect((await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows)
        .toEqual([{ n: loadMigrations().length }]);
      await verifyDatabaseSchema(client);
    });
  });

  it.each([
    'ALTER TABLE public.audit_logs DROP CONSTRAINT audit_retention',
    'ALTER TABLE public.audit_logs ADD COLUMN unwanted text',
    'ALTER TABLE public.pilot_usage ALTER COLUMN minutes_limit SET DEFAULT 100',
    'ALTER TABLE public.operations DROP CONSTRAINT operation_session_fk',
    'DROP INDEX public.one_unfinished_ai_per_tenant',
    `DROP INDEX public.one_primary_claim_per_call;
      CREATE UNIQUE INDEX one_primary_claim_per_call ON public.operations (tenant_id,call_id) WHERE kind='BOOKING'`,
    'ALTER TABLE public.call_sessions ENABLE ROW LEVEL SECURITY',
    'ALTER TABLE public.operations DISABLE TRIGGER ALL',
    `ALTER TABLE public.pilot_usage ADD CONSTRAINT invalid_usage CHECK (used_minutes>=0) NOT VALID`,
    'CREATE TABLE public.unexpected (id integer)',
    `CREATE FUNCTION public.unexpected_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
      CREATE TRIGGER unexpected BEFORE INSERT ON public.operations FOR EACH ROW EXECUTE FUNCTION public.unexpected_trigger()`,
    "UPDATE drizzle.__drizzle_migrations SET hash='PII_SENTINEL'",
    'DELETE FROM drizzle.__drizzle_migrations',
  ])('refuses catalog/history drift %# with a fixed safe error', async (change) => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      await runMigrations(client);
      await client.query(change);
      const error = await verifyDatabaseSchema(client).catch((error: unknown) => error);
      expect(error).toMatchObject({ code: 'SCHEMA_INVALID', message: 'SCHEMA_INVALID' });
      expect(error).not.toHaveProperty('cause');
      expect(String(error)).not.toContain('PII_SENTINEL');
      // The shared session lock is released even on a mismatch.
      const other = await fixture.connect();
      expect((await other.query('SELECT pg_try_advisory_lock(1735159667,1) AS locked')).rows).toEqual([{ locked: true }]);
      await other.query('SELECT pg_advisory_unlock(1735159667,1)');
    });
  });

  it('reports a disconnected dependency without exposing a driver error', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      await client.end();
      await expect(databaseStartupChecks(client).verifyDatabase()).rejects.toMatchObject({ message: 'DATABASE_UNAVAILABLE' });
    });
  });
});
