import { writeFile } from 'node:fs/promises';
import { catalogFingerprint } from '../src/infrastructure/database/catalog.js';
import { loadMigrations, runMigrations } from '../src/infrastructure/database/migrations.js';
import { schemaFingerprintPath } from '../src/infrastructure/database/verify-schema.js';
import { withTemporaryPostgres } from '../tests/helpers/temporary-postgres.js';

// No URL argument/environment target: always creates/removes its own cluster.
try {
  await withTemporaryPostgres(async (fixture) => {
    const client = await fixture.connect();
    const version = await client.query<{ version: string }>("SELECT current_setting('server_version_num') AS version");
    if (Math.floor(Number(version.rows[0]?.version) / 10_000) !== 16) throw new Error();
    await runMigrations(client);
    const fingerprint = {
      format: 1, postgresMajor: 16, catalogHash: await catalogFingerprint(client),
      migrations: loadMigrations().map((file) => ({ hash: file.hash, when: file.folderMillis })),
    };
    await writeFile(schemaFingerprintPath, `${JSON.stringify(fingerprint, null, 2)}\n`);
  });
  process.stdout.write('SCHEMA_FINGERPRINT_GENERATED\n');
} catch {
  process.stderr.write('SCHEMA_FINGERPRINT_GENERATION_FAILED\n');
  process.exitCode = 1;
}
