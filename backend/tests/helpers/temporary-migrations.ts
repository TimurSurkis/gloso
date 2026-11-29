import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function writeMigrations(folder: string, statements: readonly string[]): Promise<void> {
  await mkdir(join(folder, 'meta'), { recursive: true });
  const entries = statements.map((_, idx) => ({
    idx, version: '7', when: 1_790_000_000_000 + idx,
    tag: `${String(idx).padStart(4, '0')}_fixture`, breakpoints: true,
  }));
  await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ version: '7', dialect: 'postgresql', entries }));
  await Promise.all(statements.map((text, idx) => writeFile(join(folder, `${entries[idx]?.tag}.sql`), text)));
}

export async function withTemporaryMigrations<T>(statements: readonly string[], run: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(process.env.GLOSO_TEST_TMPDIR ?? tmpdir(), 'gloso-migrations-'));
  try {
    await writeMigrations(folder, statements);
    return await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
