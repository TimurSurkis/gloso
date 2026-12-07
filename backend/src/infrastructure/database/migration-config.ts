import { isAbsolute } from 'node:path';
import type { ClientConfig } from 'pg';

export class MigrationConfigurationError extends Error {
  constructor() { super('MIGRATION_CONFIGURATION_INVALID'); }
}

/** Dedicated local-only command config. DATABASE_URL and PG* are never read.
 * Optional Unix socket host is useful for private temporary clusters.
 */
export function readMigrationConfig(env: NodeJS.ProcessEnv): ClientConfig {
  try {
    if (!['development', 'test'].includes(env.NODE_ENV ?? '') || !['mock', 'twilio'].includes(env.PROVIDER_MODE ?? '')
      || !env.MIGRATION_DATABASE_URL || !env.MIGRATION_CONFIRM_DATABASE) throw new Error();
    const url = new URL(env.MIGRATION_DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hash !== ''
      || !['127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error();
    // No PGOPTIONS/service/SSL/files/remote hosts smuggled through query params.
    const entries = [...url.searchParams.entries()];
    if (entries.length > 1 || entries.some(([key]) => key !== 'host')) throw new Error();
    const socket = url.searchParams.get('host');
    if (socket !== null && (!isAbsolute(socket) || socket.includes('\0'))) throw new Error();
    const database = decodeURIComponent(url.pathname.slice(1));
    const user = decodeURIComponent(url.username);
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(database) || database !== env.MIGRATION_CONFIRM_DATABASE
      || ['postgres', 'template0', 'template1'].includes(database) || user === '') throw new Error();
    return {
      host: socket ?? (url.hostname === '[::1]' ? '::1' : '127.0.0.1'),
      port: Number(url.port || 5432),
      database, user, password: decodeURIComponent(url.password), ssl: false,
      application_name: 'gloso_local_migrations', connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
    };
  } catch {
    throw new MigrationConfigurationError();
  }
}
