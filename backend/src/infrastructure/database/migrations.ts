import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';
import { MigrationError, loadMigrations, migrationsFolder } from './migration-files.js';
export { MigrationError, loadMigrations, migrationsFolder } from './migration-files.js';
export type { MigrationErrorCode } from './migration-files.js';

/** Caller owns one dedicated connected Client, not a pool or an open transaction.
 * Drizzle's stock migrator checks only the latest timestamp and starts its own
 * session transaction (even when passed a tx). Execute Drizzle-generated SQL
 * here under a single real transaction instead of nesting that migrator.
 */
export async function runMigrations(client: Client, folder = migrationsFolder): Promise<{ applied: number }> {
  const migrations = loadMigrations(folder);
  try {
    return await drizzle(client, { logger: false }).transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      // Reserved two-int namespace; disjoint from tenant's one-bigint locks.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1735159667, 1)`);
      await tx.execute(sql`SET LOCAL search_path = public, pg_catalog`);
      await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS drizzle`);
      await tx.execute(sql`CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
      )`);
      const history = await tx.execute<{ id: number; hash: string; created_at: string | null }>(sql`
        SELECT id, hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id
      `);
      if (history.rows.length > migrations.length || history.rows.some((row, index) => {
        const migration = migrations[index];
        // PostgreSQL sequences can legitimately have gaps after rollback.
        return !Number.isSafeInteger(row.id) || row.id < 1 || row.hash !== migration?.hash
          || row.created_at !== String(migration?.folderMillis);
      })) throw new MigrationError('MIGRATION_HISTORY_INVALID');

      for (const migration of migrations.slice(history.rows.length)) {
        for (const statement of migration.sql) {
          if (statement.trim() !== '') await tx.execute(sql.raw(statement));
        }
        await tx.execute(sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
          VALUES (${migration.hash}, ${migration.folderMillis})`);
      }
      return { applied: migrations.length - history.rows.length };
    }, { isolationLevel: 'read committed' });
  } catch (error: unknown) {
    // No raw driver SQL/params/credentials (including nested cause) escape.
    throw new MigrationError(error instanceof MigrationError ? error.code : 'MIGRATION_FAILED');
  }
}
