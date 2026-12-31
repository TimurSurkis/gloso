import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadMigrations, runMigrations } from '../../src/infrastructure/database/migrations.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';
import { withTemporaryMigrations, writeMigrations } from '../helpers/temporary-migrations.js';

const execute = promisify(execFile);

describe('explicit migrations on freshly allocated PostgreSQL only', () => {
  const migrationCount = loadMigrations().length;

  it('applies 14 tables, keeps data and is a no-op on reapply', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      expect(await runMigrations(client)).toEqual({ applied: migrationCount });
      expect((await client.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows).toEqual([{ n: 14 }]);
      await client.query('INSERT INTO tenants VALUES ($1)', ['00000000-0000-4000-8000-000000000001']);
      expect(await runMigrations(client)).toEqual({ applied: 0 });
      expect((await client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 1 }]);
      expect((await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows).toEqual([{ n: migrationCount }]);
    });
  });

  it('serializes two actual CLI processes under the same advisory lock', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const blocker = await fixture.connect();
      const observer = await fixture.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(1735159667, 1)');
      const url = new URL(`postgresql://gloso_test@127.0.0.1:55487/${fixture.databaseName}`);
      url.searchParams.set('host', fixture.socketDirectory);
      const commands = [0, 1].map(() => execute(process.execPath, ['--import', 'tsx', 'src/commands/db-migrate.ts'], {
        cwd: resolve(import.meta.dirname, '../..'), timeout: 20_000,
        env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock',
          MIGRATION_DATABASE_URL: url.toString(), MIGRATION_CONFIRM_DATABASE: fixture.databaseName,
          DATABASE_URL: 'PII_SENTINEL', PGHOST: 'remote.invalid', PGSSLMODE: 'require',
          PGOPTIONS: '-c invalid_fixture_setting=PII_SENTINEL', PGSSLNEGOTIATION: 'invalid', PGPASSWORD: 'PII_SENTINEL' },
      }));
      // Attach handlers immediately; release blocker even on an assertion failure.
      const results = Promise.allSettled(commands);
      try {
        let waiting = 0;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const result = await observer.query(`SELECT count(*)::int AS n FROM pg_locks l
            JOIN pg_stat_activity a USING (pid) WHERE a.application_name='gloso_local_migrations'
            AND l.locktype='advisory' AND NOT l.granted`);
          waiting = result.rows[0].n as number;
          if (waiting === 2) break;
          await delay(20);
        }
        expect(waiting).toBe(2);
      } finally {
        await blocker.query('COMMIT');
        await results;
      }
      for (const result of await results) {
        expect(result.status).toBe('fulfilled');
        if (result.status !== 'fulfilled') throw new Error('CLI_MIGRATION_TEST_FAILED');
        expect(result.value.stdout).toBe('');
        expect(JSON.parse(result.value.stderr.trim())).toEqual({ module: 'database', code: 'MIGRATIONS_APPLIED' });
      }
      expect((await observer.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows).toEqual([{ n: migrationCount }]);
    });
  });

  it('rolls back all pending DDL and history on failure, then permits retry', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      await withTemporaryMigrations(['CREATE TABLE fixture_first (id integer)', 'SELECT PII_SENTINEL FROM fixture_missing'], async (folder) => {
        await expect(runMigrations(client, folder)).rejects.toThrow(/^MIGRATION_FAILED$/);
        expect((await client.query("SELECT to_regclass('public.fixture_first') AS probe, to_regnamespace('drizzle') AS history")).rows)
          .toEqual([{ probe: null, history: null }]);
        await writeMigrations(folder, ['CREATE TABLE fixture_first (id integer)', 'CREATE TABLE fixture_second (id integer)']);
        expect(await runMigrations(client, folder)).toEqual({ applied: 2 });
        expect(await runMigrations(client, folder)).toEqual({ applied: 0 });
      });
    });
  });

  it('rolls back only pending changes on upgrade failure; sequence gaps are not history loss', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      const first = 'CREATE TABLE fixture_first (id integer)';
      const second = 'CREATE TABLE fixture_second (id integer)';
      await withTemporaryMigrations([first], async (folder) => {
        await runMigrations(client, folder);
        await writeMigrations(folder, [first, second, 'SELECT PII_SENTINEL FROM fixture_missing']);
        await expect(runMigrations(client, folder)).rejects.toThrow(/^MIGRATION_FAILED$/);
        expect((await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows).toEqual([{ n: 1 }]);
        expect((await client.query("SELECT to_regclass('fixture_second') AS probe")).rows).toEqual([{ probe: null }]);
        await writeMigrations(folder, [first, second, 'CREATE TABLE fixture_third (id integer)']);
        expect(await runMigrations(client, folder)).toEqual({ applied: 2 });
        expect(await runMigrations(client, folder)).toEqual({ applied: 0 });
      });
    });
  });

  it('rejects edited already-applied SQL, even if its journal timestamp is unchanged', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      await withTemporaryMigrations(['CREATE TABLE fixture_first (id integer)'], async (folder) => {
        await runMigrations(client, folder);
        await writeMigrations(folder, ['CREATE TABLE fixture_first (id bigint)']);
        await expect(runMigrations(client, folder)).rejects.toThrow(/^MIGRATION_HISTORY_INVALID$/);
        expect((await client.query("SELECT data_type FROM information_schema.columns WHERE table_name='fixture_first'")).rows)
          .toEqual([{ data_type: 'integer' }]);
      });
    });
  });

  it.each(['hash', 'timestamp', 'missing-prefix', 'extra-entry'])('rejects %s in the full history without applying pending SQL', async (mutation) => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      const statements = ['CREATE TABLE fixture_first (id integer)', 'CREATE TABLE fixture_second (id integer)'];
      await withTemporaryMigrations(statements, async (folder) => {
        await runMigrations(client, folder);
        if (mutation === 'hash') await client.query("UPDATE drizzle.__drizzle_migrations SET hash='PII_SENTINEL' WHERE id=1");
        if (mutation === 'timestamp') await client.query('UPDATE drizzle.__drizzle_migrations SET created_at=1 WHERE id=1');
        if (mutation === 'missing-prefix') await client.query('DELETE FROM drizzle.__drizzle_migrations WHERE id=1');
        if (mutation === 'extra-entry') await client.query("INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES ('unknown',0),('unknown',1)");
        await writeMigrations(folder, [...statements, 'CREATE TABLE fixture_pending (id integer)']);
        await expect(runMigrations(client, folder)).rejects.toThrow(/^MIGRATION_HISTORY_INVALID$/);
        expect((await client.query("SELECT to_regclass('fixture_pending') AS probe")).rows).toEqual([{ probe: null }]);
      });
    });
  });
});
