import { Client } from 'pg';
import { MigrationError, runMigrations } from '../infrastructure/database/migrations.js';
import { MigrationConfigurationError, readMigrationConfig } from '../infrastructure/database/migration-config.js';
import { readNeonStagingMigrationConfig } from '../infrastructure/database/neon-staging-config.js';
import { verifyDatabaseSchema } from '../infrastructure/database/verify-schema.js';
import { DatabaseError } from '../infrastructure/database/database-error.js';

// Deliberately separate from HTTP startup. Never print URL/DB name/driver errors.
let client: Client | undefined;
let failed = false;
const reportFailure = (error: unknown) => {
  if (failed) return;
  failed = true;
  process.exitCode = 1;
  const code = error instanceof MigrationConfigurationError ? 'MIGRATION_CONFIGURATION_INVALID'
    : error instanceof MigrationError || error instanceof DatabaseError ? error.code : 'MIGRATION_FAILED';
  process.stderr.write(`${JSON.stringify({ module: 'database', code })}\n`);
};

try {
  const staging = process.env.GLOSO_NEON_STAGING !== undefined;
  const config = staging ? readNeonStagingMigrationConfig(process.env) : readMigrationConfig(process.env);
  // pg also consults PGOPTIONS/PGPASSWORD/etc for falsy or omitted config.
  // This dedicated command process must not inherit implicit working-DB config.
  for (const key of Object.keys(process.env)) if (key.startsWith('PG')) delete process.env[key];
  client = new Client(config);
  client.on('error', reportFailure);
  await client.connect();
  if (staging) {
    const version = await client.query<{ major: number }>("SELECT current_setting('server_version_num')::integer / 10000 AS major");
    if (version.rows[0]?.major !== 16) throw new DatabaseError('SCHEMA_INVALID');
  }
  await runMigrations(client);
  if (staging) await verifyDatabaseSchema(client);
} catch (error: unknown) {
  reportFailure(error);
} finally {
  try { await client?.end(); } catch { reportFailure(undefined); }
}
if (!failed) process.stderr.write(`${JSON.stringify({ module: 'database', code: 'MIGRATIONS_APPLIED' })}\n`);
