import type { ClientConfig } from 'pg';
import { ConfigurationError } from '../../config.js';
import { MigrationConfigurationError } from './migration-config.js';

// The migration and runtime credentials are independently supplied; neither falls back to the other.
function directStagingConfig(env: NodeJS.ProcessEnv, value: string | undefined, database: string | undefined): ClientConfig {
  if (env.NODE_ENV !== 'test' || env.PROVIDER_MODE !== 'twilio' || env.GLOSO_NEON_STAGING !== 'enabled'
    || database !== 'gloso_staging') throw new Error();
  const url = new URL(value ?? '');
  const params = [...url.searchParams.entries()];
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hash !== ''
    || !/^ep-[a-z0-9]+(?:-[a-z0-9]+)*(?:\.c-[0-9]+)?\.eu-central-1\.aws\.neon\.tech$/.test(url.hostname)
    || url.hostname.split('.')[0]!.endsWith('-pooler')
    || (url.port !== '' && url.port !== '5432')
    || url.pathname !== '/gloso_staging'
    || params.length !== 1 || params[0]?.[0] !== 'sslmode' || !['require', 'verify-full'].includes(params[0][1])) {
    throw new Error();
  }
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (!user || !password || user.includes('\0') || password.includes('\0')) throw new Error();
  return {
    host: url.hostname, port: 5432, database: 'gloso_staging', user, password,
    ssl: { rejectUnauthorized: true, servername: url.hostname },
    enableChannelBinding: true,
    connectionTimeoutMillis: 10_000, statement_timeout: 30_000,
  };
}

export function readNeonStagingMigrationConfig(env: NodeJS.ProcessEnv): ClientConfig {
  try {
    if (env.MIGRATION_DATABASE_URL !== undefined || env.MIGRATION_CONFIRM_DATABASE !== undefined) throw new Error();
    return { ...directStagingConfig(env, env.STAGING_MIGRATION_DATABASE_URL, env.STAGING_MIGRATION_CONFIRM_DATABASE),
      application_name: 'gloso_staging_migrations' };
  } catch {
    throw new MigrationConfigurationError();
  }
}

export function readNeonStagingRuntimeConfig(env: NodeJS.ProcessEnv): ClientConfig {
  try {
    if (env.LOCAL_DATABASE_URL !== undefined || env.LOCAL_CONFIRM_DATABASE !== undefined) throw new Error();
    return { ...directStagingConfig(env, env.STAGING_DATABASE_URL, env.STAGING_CONFIRM_DATABASE),
      application_name: 'gloso_staging_backend' };
  } catch {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
}
