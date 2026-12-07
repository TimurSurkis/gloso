import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadMigrations } from '../../src/infrastructure/database/migrations.js';
import { readMigrationConfig } from '../../src/infrastructure/database/migration-config.js';
import { readNeonStagingMigrationConfig } from '../../src/infrastructure/database/neon-staging-config.js';
import { withTemporaryMigrations } from '../helpers/temporary-migrations.js';

const valid = () => ({ NODE_ENV: 'test', PROVIDER_MODE: 'mock',
  MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local', MIGRATION_CONFIRM_DATABASE: 'gloso_local' });

describe('local explicit migration configuration', () => {
  it('uses only dedicated confirmed local parameters, not DATABASE_URL/PG*', () => {
    expect(readMigrationConfig({ ...valid(), DATABASE_URL: 'PII_SENTINEL', PGHOST: 'remote.invalid', PGSSLMODE: 'require' }))
      .toMatchObject({ host: '127.0.0.1', database: 'gloso_local', user: 'fixture', password: '', ssl: false });
  });

  it('supports numeric IPv6 loopback and private Unix sockets explicitly', () => {
    expect(readMigrationConfig({ ...valid(), MIGRATION_DATABASE_URL: 'postgres://fixture@[::1]:55487/gloso_local' }))
      .toMatchObject({ host: '::1', port: 55487 });
    expect(readMigrationConfig({ ...valid(), MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local?host=%2Ftmp%2Fopencode%2Fsocket' }))
      .toMatchObject({ host: '/tmp/opencode/socket' });
  });

  it.each([
    { NODE_ENV: 'production' }, { NODE_ENV: undefined }, { PROVIDER_MODE: 'live' },
    { MIGRATION_DATABASE_URL: undefined }, { MIGRATION_CONFIRM_DATABASE: undefined },
    { MIGRATION_CONFIRM_DATABASE: 'different' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@localhost/gloso_local' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@remote.invalid/gloso_local' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.2/gloso_local' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local?host=remote.invalid' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local?options=PII_SENTINEL' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local?sslmode=require' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local?host=/a&host=/b' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local#PII_SENTINEL' },
    { MIGRATION_DATABASE_URL: 'https://fixture@127.0.0.1/gloso_local' },
    { MIGRATION_DATABASE_URL: 'postgresql://127.0.0.1/gloso_local' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/postgres', MIGRATION_CONFIRM_DATABASE: 'postgres' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso%2Fother' },
  ])('rejects unsafe or ambiguous config %# without echo', (overrides) => {
    expect(() => readMigrationConfig({ ...valid(), ...overrides })).toThrow(/^MIGRATION_CONFIGURATION_INVALID$/);
  });
});

describe('hosted staging migration configuration', () => {
  const host = 'ep-fixture-123.eu-central-1.aws.neon.tech';
  const url = `postgresql://fixture:synthetic@${host}/gloso_staging?sslmode=require`;
  const staging = { NODE_ENV: 'test', PROVIDER_MODE: 'twilio', GLOSO_NEON_STAGING: 'enabled',
    STAGING_MIGRATION_DATABASE_URL: url, STAGING_MIGRATION_CONFIRM_DATABASE: 'gloso_staging' };

  it('uses the direct Frankfurt endpoint with verified TLS', () => {
    expect(readNeonStagingMigrationConfig({ ...staging, DATABASE_URL: 'unused', PGSSLMODE: 'disable' }))
      .toMatchObject({ host, database: 'gloso_staging', ssl: { rejectUnauthorized: true, servername: host },
        enableChannelBinding: true });
    const cellHost = host.replace('.eu-central-1', '.c-9.eu-central-1');
    expect(readNeonStagingMigrationConfig({ ...staging, STAGING_MIGRATION_DATABASE_URL: url.replace(host, cellHost) }))
      .toMatchObject({ host: cellHost, ssl: { servername: cellHost } });
  });

  it.each([
    { NODE_ENV: 'production' }, { PROVIDER_MODE: 'mock' }, { GLOSO_NEON_STAGING: undefined },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local' },
    { STAGING_MIGRATION_CONFIRM_DATABASE: 'other' },
    { STAGING_MIGRATION_DATABASE_URL: url.replace('123.', '123-pooler.') },
    { STAGING_MIGRATION_DATABASE_URL: url.replace('123.', '123-pooler.c-9.') },
    { STAGING_MIGRATION_DATABASE_URL: url.replace('eu-central-1', 'us-east-1') },
    { STAGING_MIGRATION_DATABASE_URL: url.replace('neon.tech', 'neon.tech.example.com') },
    { STAGING_MIGRATION_DATABASE_URL: url.replace('sslmode=require', 'sslmode=disable') },
    { STAGING_MIGRATION_DATABASE_URL: url + '&sslmode=require' },
    { STAGING_MIGRATION_DATABASE_URL: url.replace('/gloso_staging', '/neondb') },
  ])('rejects unsafe or ambiguous staging parameters %#', (overrides) => {
    expect(() => readNeonStagingMigrationConfig({ ...staging, ...overrides })).toThrow(/^MIGRATION_CONFIGURATION_INVALID$/);
  });
});

describe('Drizzle migration artifacts', () => {
  it('loads the real journal/SQL and hashes without DB credentials', () => {
    const migrations = loadMigrations();
    expect(migrations).toHaveLength(2);
    expect(migrations[0]?.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(migrations[0]?.sql.filter((statement) => statement.includes('CREATE TABLE'))).toHaveLength(14);
  });

  it.each(['bad-json', 'path', 'duplicate-time', 'wrong-index', 'missing-sql', 'empty-sql'])('rejects %s with a fixed error', async (mutation) => {
    await withTemporaryMigrations(['SELECT 1', 'SELECT 2'], async (folder) => {
      const entries = [0, 1].map((idx) => ({ idx, version: '7', when: 100 + idx, tag: `000${idx}_fixture`, breakpoints: true }));
      if (mutation === 'path') entries[0]!.tag = '../PII_SENTINEL';
      if (mutation === 'duplicate-time') entries[1]!.when = 100;
      if (mutation === 'wrong-index') entries[0]!.idx = 4;
      if (mutation === 'missing-sql') entries[0]!.tag = '0000_missing';
      if (mutation === 'empty-sql') await writeFile(join(folder, '0000_fixture.sql'), '   ');
      await writeFile(join(folder, 'meta/_journal.json'), mutation === 'bad-json' ? 'PII_SENTINEL' : JSON.stringify({ version: '7', dialect: 'postgresql', entries }));
      expect(() => loadMigrations(folder)).toThrow(/^MIGRATION_FILES_INVALID$/);
    });
  });
});
