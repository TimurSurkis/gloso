import { access } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';

afterEach(() => vi.unstubAllEnvs());

describe('isolated PostgreSQL 16 + pg + Drizzle compatibility', () => {
  it('ignores working DATABASE_URL/PG* and uses a newly allocated private socket', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://PII_SENTINEL:invalid@127.0.0.1:1/DO_NOT_USE');
    vi.stubEnv('PGHOST', 'not-a-database.invalid');
    vi.stubEnv('PGDATABASE', 'DO_NOT_USE');
    vi.stubEnv('PGPASSWORD', 'PII_SENTINEL');
    vi.stubEnv('PGSSLMODE', 'require');
    let socket = '';
    await withTemporaryPostgres(async (fixture) => {
      socket = fixture.socketDirectory;
      const client = await fixture.connect();
      const database = drizzle(client, { logger: false });
      const identity = await database.execute(sql`SELECT current_database() AS name, current_setting('server_version') AS version, inet_server_addr() AS tcp`);
      expect(identity.rows[0]?.name).toBe(fixture.databaseName);
      expect(identity.rows[0]?.name).toMatch(/^gloso_test_[a-f0-9]{32}$/);
      expect(identity.rows[0]?.version).toMatch(/^16\./);
      expect(identity.rows[0]?.tcp).toBeNull();
      await database.execute(sql`CREATE TABLE fixture (value integer NOT NULL)`);
      await database.transaction(async (transaction) => {
        await transaction.execute(sql`INSERT INTO fixture VALUES (${7})`);
      });
      expect((await database.execute(sql`SELECT value FROM fixture`)).rows).toEqual([{ value: 7 }]);
      await expect(database.transaction(async (transaction) => {
        await transaction.execute(sql`INSERT INTO fixture VALUES (${9})`);
        throw new Error('FIXTURE_ROLLBACK');
      })).rejects.toThrow('FIXTURE_ROLLBACK');
      expect((await database.execute(sql`SELECT count(*)::int AS count FROM fixture`)).rows[0]?.count).toBe(1);
    });
    await expect(access(socket)).rejects.toThrow();
  });

  it('stops and removes only the allocated cluster when a test body fails', async () => {
    let socket = '';
    await expect(withTemporaryPostgres(async (fixture) => {
      socket = fixture.socketDirectory;
      await fixture.connect();
      throw new Error('SYNTHETIC_TEST_FAILURE');
    })).rejects.toThrow('SYNTHETIC_TEST_FAILURE');
    await expect(access(socket)).rejects.toThrow();
  });
});
