import { Client } from 'pg';
import { MigrationError, runMigrations } from '../infrastructure/database/migrations.js';
import { MigrationConfigurationError, readMigrationConfig } from '../infrastructure/database/migration-config.js';

// Deliberately separate from HTTP startup. Never print URL/DB name/driver errors.
let client: Client | undefined;
let failed = false;
const reportFailure = (error: unknown) => {
  if (failed) return;
  failed = true;
  process.exitCode = 1;
  const code = error instanceof MigrationConfigurationError ? 'MIGRATION_CONFIGURATION_INVALID'
    : error instanceof MigrationError ? error.code : 'MIGRATION_FAILED';
  process.stderr.write(`${JSON.stringify({ module: 'database', code })}\n`);
};

try {
  const config = readMigrationConfig(process.env);
  // pg also consults PGOPTIONS/PGPASSWORD/etc for falsy or omitted config.
  // This dedicated command process must not inherit implicit working-DB config.
  for (const key of Object.keys(process.env)) if (key.startsWith('PG')) delete process.env[key];
  client = new Client(config);
  client.on('error', reportFailure);
  await client.connect();
  await runMigrations(client);
} catch (error: unknown) {
  reportFailure(error);
} finally {
  try { await client?.end(); } catch { reportFailure(undefined); }
}
if (!failed) process.stderr.write(`${JSON.stringify({ module: 'database', code: 'MIGRATIONS_APPLIED' })}\n`);
