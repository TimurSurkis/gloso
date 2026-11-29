import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import type { TemporaryDatabase } from '../helpers/temporary-postgres.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';
import { keyringConfig } from '../helpers/keyring.js';
import { registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';

async function backend(fixture: TemporaryDatabase, extra: NodeJS.ProcessEnv = {}) {
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const address = reserve.address();
  if (address === null || typeof address === 'string') throw new Error('TEST_ADDRESS_INVALID');
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  const url = new URL(`postgresql://gloso_test@127.0.0.1:55487/${fixture.databaseName}`);
  url.searchParams.set('host', fixture.socketDirectory);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: resolve(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock', HTTP_PORT: String(address.port),
      ADMIN_API_TOKEN: randomBytes(32).toString('hex'), LOCAL_DATABASE_URL: url.toString(), LOCAL_CONFIRM_DATABASE: fixture.databaseName,
      DATABASE_URL: 'PII_SENTINEL', PGOPTIONS: '-c invalid_setting=PII_SENTINEL', PGSSLMODE: 'require', ...extra },
  });
  let output = '';
  let stdout = '';
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  return {
    url: `http://127.0.0.1:${address.port}`, exited,
    async waitFor(code: string) {
      const timeout = AbortSignal.timeout(10_000);
      while (!output.includes(`"code":"${code}"`)) {
        if (child.exitCode !== null) throw new Error('TEST_PROCESS_EXITED');
        // This test wait is event-driven and bounded, never a production poller.
        await Promise.race([once(child.stderr, 'data', { signal: timeout }), exited.then(() => undefined)]);
      }
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const timeout = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
      try { return await exited; } finally { clearTimeout(timeout); }
    },
    assertSafeLogs() {
      expect(stdout).toBe('');
      expect(output).not.toContain('PII_SENTINEL');
      for (const line of output.trim().split('\n')) {
        const event = JSON.parse(line) as { module: string; code: string };
        expect(Object.keys(event).sort()).toEqual(['code', 'module']);
        expect(event.module).toBe('bootstrap');
        expect(['SERVER_STARTED', 'SERVER_STOPPED', 'DATABASE_PREPARED', 'STARTUP_FAILED', 'SERVER_READY', 'KEY_CONFIGURATION_INVALID', 'DATABASE_UNAVAILABLE']).toContain(event.code);
      }
    },
  };
}

describe('actual local HTTP process database preparation', () => {
  it('rejects an unmigrated DB, exits safely and never auto-migrates it', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const process = await backend(fixture);
      try {
        await process.waitFor('STARTUP_FAILED');
        expect(await process.exited).toBe(1);
        const client = await fixture.connect();
        expect((await client.query("SELECT to_regnamespace('drizzle') AS schema")).rows).toEqual([{ schema: null }]);
        process.assertSafeLogs();
      } finally { await process.stop(); }
    });
  });

  it('prepares and cleans a migrated DB on start/restart, but keeps HTTP readiness false without key checks', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      await runMigrations(client);
      const tenant = randomUUID();
      await client.query('INSERT INTO tenants VALUES ($1)', [tenant]);
      await client.query(`INSERT INTO audit_logs (audit_id,tenant_id,hour_start,expires_at,format_version,key_id,nonce,ciphertext,auth_tag)
        VALUES ($1,$2,'2000-01-01','2000-01-31',1,'fixture',$3,$4,$5)`, [randomUUID(), tenant, randomBytes(12), randomBytes(6), randomBytes(16)]);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const process = await backend(fixture);
        try {
          await process.waitFor('DATABASE_PREPARED');
          expect((await fetch(`${process.url}/health/live`)).status).toBe(200);
          const readiness = await fetch(`${process.url}/health/ready`);
          expect(readiness.status).toBe(503);
          expect(await readiness.json()).toEqual({ ready: false });
          expect((await client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
          expect(await process.stop()).toBe(0);
          process.assertSafeLogs();
        } finally { await process.stop(); }
      }
    });
  });

  it('opens local readiness only with validated keys/registered budget, then closes on DB loss', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      const process = await backend(fixture, { LOCAL_KEYRING_JSON: JSON.stringify(keyringConfig()) });
      try {
        await process.waitFor('SERVER_READY');
        const response = await fetch(`${process.url}/health/ready`);
        expect(response.status).toBe(200); expect(await response.json()).toEqual({ ready: true });
        // Readiness is not a claim that any business endpoint exists yet.
        expect((await fetch(`${process.url}/tools/bookings`)).status).toBe(404);
        await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='gloso_local_backend' AND pid<>pg_backend_pid()");
        expect(await process.exited).toBe(1);
        process.assertSafeLogs();
      } finally { await process.stop(); }
    });
  });

  it.each(['missing-budget', 'malformed-keys'])('fails closed for %s without registration/secret echo', async (scenario) => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client);
      const process = await backend(fixture, { LOCAL_KEYRING_JSON: scenario === 'malformed-keys' ? 'PII_SENTINEL' : JSON.stringify(keyringConfig()) });
      try {
        await process.waitFor(scenario === 'malformed-keys' ? 'KEY_CONFIGURATION_INVALID' : 'STARTUP_FAILED');
        expect(await process.exited).toBe(1);
        expect((await client.query('SELECT count(*)::int AS n FROM audit_key_budgets')).rows).toEqual([{ n: 0 }]);
        process.assertSafeLogs();
      } finally { await process.stop(); }
    });
  });
});
