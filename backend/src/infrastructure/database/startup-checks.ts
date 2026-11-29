import type { Client } from 'pg';
import type { StartupChecks } from '../../shared/application/startup.js';
import { DatabaseError } from './database-error.js';
import { cleanupExpiredData } from './retention.js';
import { verifyDatabaseSchema } from './verify-schema.js';

/** Actual database-side checks for the startup barrier. Key configuration must
 * also be supplied by the composition root before enabling HTTP readiness.
 */
export function databaseStartupChecks(client: Client): StartupChecks {
  return {
    async verifyDatabase() {
      try { await client.query('SELECT 1'); }
      catch { throw new DatabaseError('DATABASE_UNAVAILABLE'); }
    },
    verifySchema: () => verifyDatabaseSchema(client),
    cleanupExpired: () => cleanupExpiredData(client),
  };
}
