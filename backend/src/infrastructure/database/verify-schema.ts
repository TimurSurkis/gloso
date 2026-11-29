import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';
import { z } from 'zod';
import { catalogFingerprint } from './catalog.js';
import { DatabaseError } from './database-error.js';
import { loadMigrations } from './migration-files.js';

export const schemaFingerprintPath = fileURLToPath(new URL('../../../drizzle/schema-fingerprint.json', import.meta.url));
const manifestSchema = z.object({
  format: z.literal(1),
  postgresMajor: z.literal(16),
  catalogHash: z.string().regex(/^[a-f0-9]{64}$/),
  migrations: z.array(z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/), when: z.number().int().positive() }).strict()).min(1),
}).strict();

/** Caller supplies a dedicated, connected Client, never a pool/open transaction.
 * No DDL or migration application. Shared lock excludes our explicit migrator.
 * This is a startup check, not protection against later manual ALTER/DB rollback.
 */
export async function verifyDatabaseSchema(client: Client): Promise<void> {
  let locked = false;
  try {
    const expected = manifestSchema.parse(JSON.parse(readFileSync(schemaFingerprintPath, 'utf8')));
    const files = loadMigrations();
    if (JSON.stringify(files.map((file) => ({ hash: file.hash, when: file.folderMillis }))) !== JSON.stringify(expected.migrations)) throw new Error();
    // A session-level shared lock spans the independent read-only catalog tx.
    await client.query("SET lock_timeout='10s'");
    await client.query('SELECT pg_advisory_lock_shared(1735159667,1)');
    locked = true;
    const version = await client.query<{ version: string }>("SELECT current_setting('server_version_num') AS version");
    if (Math.floor(Number(version.rows[0]?.version) / 10_000) !== expected.postgresMajor) throw new Error();
    const history = await client.query<{ id: number; hash: string; when: string | null }>(
      'SELECT id,hash,created_at::text AS when FROM drizzle.__drizzle_migrations ORDER BY id');
    if (history.rows.length !== expected.migrations.length || history.rows.some((row, i) =>
      !Number.isSafeInteger(row.id) || row.id < 1 || row.hash !== expected.migrations[i]?.hash || row.when !== String(expected.migrations[i]?.when))) throw new Error();
    if (await catalogFingerprint(client) !== expected.catalogHash) throw new Error();
  } catch {
    throw new DatabaseError('SCHEMA_INVALID');
  } finally {
    if (locked) {
      try { await client.query('SELECT pg_advisory_unlock_shared(1735159667,1)'); }
      catch { throw new DatabaseError('SCHEMA_INVALID'); }
    }
  }
}
