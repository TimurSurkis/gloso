import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { MigrationMeta } from 'drizzle-orm/migrator';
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
  version: z.literal('7'), dialect: z.literal('postgresql'),
  entries: z.array(z.object({
    idx: z.number().int().nonnegative(), version: z.literal('7'),
    when: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    tag: z.string().regex(/^\d{4}_[a-z0-9_]+$/), breakpoints: z.boolean(),
  }).strict()).min(1),
}).strict();

/** Artifact reading only: this module never applies SQL or connects to a DB. */
export function loadMigrations(folder = migrationsFolder): MigrationMeta[] {
  try {
    const journal = journalSchema.parse(JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8')));
    const tags = new Set<string>();
    for (const [index, entry] of journal.entries.entries()) {
      if (entry.idx !== index || !entry.tag.startsWith(`${String(index).padStart(4, '0')}_`)
        || tags.has(entry.tag) || entry.when <= (journal.entries[index - 1]?.when ?? 0)) throw new Error();
      tags.add(entry.tag);
    }
    const migrations = readMigrationFiles({ migrationsFolder: folder });
    if (migrations.some((migration) => migration.sql.every((statement) => statement.trim() === ''))) throw new Error();
    return migrations;
  } catch {
    throw new MigrationError('MIGRATION_FILES_INVALID');
  }
}
