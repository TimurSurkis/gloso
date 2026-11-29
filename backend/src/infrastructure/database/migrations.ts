import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { MigrationMeta } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';
import { z } from 'zod';

export const migrationsFolder = fileURLToPath(new URL('../../../drizzle/', import.meta.url));
export type MigrationErrorCode = 'MIGRATION_FILES_INVALID' | 'MIGRATION_HISTORY_INVALID' | 'MIGRATION_FAILED';

export class MigrationError extends Error {
  constructor(readonly code: MigrationErrorCode) {
    super(code);
    this.name = 'MigrationError';
  }
}

const journalSchema = z.object({
  version: z.literal('7'),
  dialect: z.literal('postgresql'),
  entries: z.array(z.object({
    idx: z.number().int().nonnegative(),
    version: z.literal('7'),
    when: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    tag: z.string().regex(/^\d{4}_[a-z0-9_]+$/),
    breakpoints: z.boolean(),
  }).strict()).min(1),
}).strict();

/** Only trusted, version-controlled migration files; never accepts HTTP SQL. */
export function loadMigrations(folder = migrationsFolder): MigrationMeta[] {
  try {
    const journal = journalSchema.parse(JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8')));
    const tags = new Set<string>();
    for (const [index, entry] of journal.entries.entries()) {
      if (entry.idx !== index || !entry.tag.startsWith(`${String(index).padStart(4, '0')}_`)
        || tags.has(entry.tag) || entry.when <= (journal.entries[index - 1]?.when ?? 0)) {
        throw new Error();
      }
      tags.add(entry.tag);
    }
    const migrations = readMigrationFiles({ migrationsFolder: folder });
    if (migrations.some((migration) => migration.sql.every((statement) => statement.trim() === ''))) throw new Error();
    return migrations;
  } catch {
    throw new MigrationError('MIGRATION_FILES_INVALID');
  }
}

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
