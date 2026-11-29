import { describe, expect, it } from 'vitest';
import { readLocalDatabaseConfig } from '../../src/infrastructure/database/local-config.js';

describe('opt-in local database startup config', () => {
  const valid = { NODE_ENV: 'test', PROVIDER_MODE: 'mock', LOCAL_DATABASE_URL: 'postgresql://fixture@127.0.0.1/gloso_local', LOCAL_CONFIRM_DATABASE: 'gloso_local' };
  it('does not connect through working or migration URLs by default', () => {
    expect(readLocalDatabaseConfig({ DATABASE_URL: 'PII_SENTINEL', MIGRATION_DATABASE_URL: valid.LOCAL_DATABASE_URL,
      MIGRATION_CONFIRM_DATABASE: 'gloso_local' })).toBeUndefined();
    expect(readLocalDatabaseConfig(valid)).toMatchObject({ host: '127.0.0.1', database: 'gloso_local' });
  });
  it.each([
    { LOCAL_CONFIRM_DATABASE: undefined }, { LOCAL_DATABASE_URL: undefined }, { LOCAL_CONFIRM_DATABASE: 'different' },
    { NODE_ENV: 'production' }, { PROVIDER_MODE: 'live' },
    { LOCAL_DATABASE_URL: 'postgresql://fixture:PII_SENTINEL@remote.invalid/gloso_local' },
  ])('rejects unsafe local DB configuration %#', (change) => {
    expect(() => readLocalDatabaseConfig({ ...valid, ...change })).toThrow(/^CONFIGURATION_INVALID$/);
  });
});
