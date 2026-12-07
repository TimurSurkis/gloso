import type { ClientConfig } from 'pg';
import { ConfigurationError } from '../../config.js';
import { readMigrationConfig } from './migration-config.js';
import { readNeonStagingRuntimeConfig } from './neon-staging-config.js';

export function readBackendDatabaseConfig(env: NodeJS.ProcessEnv): ClientConfig | undefined {
  return env.GLOSO_NEON_STAGING === undefined
    ? readLocalDatabaseConfig(env)
    : readNeonStagingRuntimeConfig(env);
}

/** Opt-in local DB preparation. Never fall back to migration/working DB URLs. */
export function readLocalDatabaseConfig(env: NodeJS.ProcessEnv): ClientConfig | undefined {
  if (env.LOCAL_DATABASE_URL === undefined && env.LOCAL_CONFIRM_DATABASE === undefined) return undefined;
  try {
    return { ...readMigrationConfig({ NODE_ENV: env.NODE_ENV ?? 'development', PROVIDER_MODE: env.PROVIDER_MODE,
      MIGRATION_DATABASE_URL: env.LOCAL_DATABASE_URL, MIGRATION_CONFIRM_DATABASE: env.LOCAL_CONFIRM_DATABASE }),
      application_name: 'gloso_local_backend' };
  } catch {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
}
