import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keyringConfig } from '../helpers/keyring.js';
import { newToken } from '../helpers/config.js';

describe('real process bootstrap fails closed', () => {
  it.each([
    { environment: 'production', expected: 'PRODUCTION_NOT_SUPPORTED' },
    { environment: 'development', expected: 'CONFIGURATION_INVALID' },
  ])('refuses $environment before binding a listener, without dumping environment', async ({ environment, expected }) => {
    const result = await new Promise<{ code: string | number | null | undefined; stdout: string; stderr: string }>((done) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
        cwd: resolve(import.meta.dirname, '../..'),
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: environment,
          PROVIDER_MODE: 'mock',
          ADMIN_API_TOKEN: 'PII_SENTINEL invalid secret',
          DATABASE_URL: 'postgresql://PII_SENTINEL@127.0.0.1:1/do_not_use',
        },
        timeout: 5_000,
      }, (error, stdout, stderr) => done({ code: error?.code, stdout, stderr }));
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim())).toEqual({ module: 'bootstrap', code: expected });
    expect(result.stderr).not.toContain('PII_SENTINEL');
    expect(result.stderr).not.toContain('SERVER_STARTED');
  });
});

describe('Admin opt-in startup guards', () => {
  it.each([
    { LOCAL_ADMIN_API: 'enabled' },
    { LOCAL_ADMIN_FIXTURES_JSON: 'PII_SENTINEL' },
  ])('rejects incomplete opt-in before listen without config echo %#', async (extra) => {
    const result = await new Promise<{ code: string | number | null | undefined; stdout: string; stderr: string }>((done) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
        cwd: resolve(import.meta.dirname, '../..'), timeout: 5_000,
        env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock', ADMIN_API_TOKEN: newToken(), ...extra },
      }, (error, stdout, stderr) => done({ code: error?.code, stdout, stderr }));
    });
    expect(result.code).toBe(1); expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim())).toEqual({ module: 'bootstrap', code: 'CONFIGURATION_INVALID' });
  });
});

describe('explicit migration entrypoint', () => {
  it.each([
    { NODE_ENV: 'production' },
    { MIGRATION_CONFIRM_DATABASE: 'different' },
    { MIGRATION_DATABASE_URL: 'postgresql://fixture:PII_SENTINEL@remote.invalid/gloso_local' },
    { MIGRATION_DATABASE_URL: undefined },
  ])('rejects unsafe config %# with one fixed event and no URL/secret', async (overrides) => {
    const result = await new Promise<{ code: string | number | null | undefined; stdout: string; stderr: string }>((done) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/commands/db-migrate.ts'], {
        cwd: resolve(import.meta.dirname, '../..'), timeout: 5_000,
        env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock',
          MIGRATION_DATABASE_URL: 'postgresql://fixture:PII_SENTINEL@127.0.0.1/gloso_local',
          MIGRATION_CONFIRM_DATABASE: 'gloso_local', ...overrides },
      }, (error, stdout, stderr) => done({ code: error?.code, stdout, stderr }));
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim())).toEqual({ module: 'database', code: 'MIGRATION_CONFIGURATION_INVALID' });
    expect(result.stderr).not.toContain('PII_SENTINEL');
  });
});

describe('local audit key registration entrypoint', () => {
  it.each(['production', 'unknown-kid', 'remote'])('refuses %s without raw secret/URL output', async (scenario) => {
    const result = await new Promise<{ code: string | number | null | undefined; stdout: string; stderr: string }>((done) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/commands/audit-key-register.ts', '--key-id', scenario === 'unknown-kid' ? 'PII_SENTINEL' : 'current'], {
        cwd: resolve(import.meta.dirname, '../..'), timeout: 5_000,
        env: { PATH: process.env.PATH ?? '', NODE_ENV: scenario === 'production' ? 'production' : 'test', PROVIDER_MODE: 'mock',
          LOCAL_DATABASE_URL: `postgresql://fixture:PII_SENTINEL@${scenario === 'remote' ? 'remote.invalid' : '127.0.0.1:1'}/gloso_local`,
          LOCAL_CONFIRM_DATABASE: 'gloso_local', LOCAL_KEYRING_JSON: JSON.stringify(keyringConfig()) },
      }, (error, stdout, stderr) => done({ code: error?.code, stdout, stderr }));
    });
    expect(result.code).toBe(1); expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim())).toEqual({ module: 'audit', code: 'AUDIT_KEY_REGISTRATION_FAILED' });
  });
});
