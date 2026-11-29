import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const execute = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');

describe('pinned dev dependency compatibility', () => {
  it('boots the Drizzle CLI without loading credentials or connecting to a database', async () => {
    const result = await execute(process.execPath, ['node_modules/drizzle-kit/bin.cjs', '--version'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '' },
    });
    expect(result.stdout).toContain('0.31.11');
    expect(result.stdout).toContain('0.45.4');
  });

  it('checks the narrow patched esbuild-kit transform path used by Drizzle', async () => {
    const script = `
      import { transformSync, transform } from '@esbuild-kit/core-utils';
      const source = 'export const value: number = 7';
      const commonjs = transformSync(source, 'fixture.ts');
      const mod = { exports: {} };
      new Function('module', 'exports', commonjs.code)(mod, mod.exports);
      if (mod.exports.value !== 7) throw new Error('TOOLCHAIN_TRANSFORM_FAILED');
      const esm = await transform(source, 'fixture.ts');
      const loaded = await import('data:text/javascript;base64,' + Buffer.from(esm.code).toString('base64'));
      if (loaded.value !== 7) throw new Error('TOOLCHAIN_TRANSFORM_FAILED');
      process.stdout.write('ok');
    `;
    const result = await execute(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', ESBK_DISABLE_CACHE: '1' },
    });
    expect(result.stdout).toBe('ok');
  });
});
