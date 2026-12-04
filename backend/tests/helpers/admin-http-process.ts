import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { expect } from 'vitest';
import type { TemporaryDatabase } from './temporary-postgres.js';

export const localAdminFixtures = { profiles: { voice: ['mock'], agent: ['mock'], calendar: ['mock'], sms: ['mock'] }, resources: [
  { kind: 'VOICE', id: '+15005550006', profile: 'mock', result: 'VERIFIED_FOR_ASSIGNMENT' },
  { kind: 'AGENT', id: 'mock-agent-demo', profile: 'mock', result: 'VERIFIED_FOR_ASSIGNMENT' },
] };
export const localAdminTenant = { display_name: 'Fixture workshop', mode: 'RELAY', voice_phone: '+15005550006', voice_profile_ref: 'mock',
  agent_ref: 'mock-agent-demo', agent_profile_ref: 'mock', employee_phone: '+15005550006', sms_profile_ref: 'mock' };

export async function adminHttpProcess(fixture: TemporaryDatabase, keys: unknown, extra: NodeJS.ProcessEnv = {}, compiled = false) {
  const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
  const address = reserve.address(); if (address === null || typeof address === 'string') throw new Error('TEST_ADDRESS');
  await new Promise<void>((done) => reserve.close(() => done()));
  const database = new URL(`postgresql://gloso_test@127.0.0.1:55487/${fixture.databaseName}`); database.searchParams.set('host', fixture.socketDirectory);
  const token = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, compiled ? ['dist/main.js'] : ['--import', 'tsx', 'src/main.ts'], {
    cwd: resolve(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock', HTTP_PORT: String(address.port), ADMIN_API_TOKEN: token,
      LOCAL_DATABASE_URL: database.toString(), LOCAL_CONFIRM_DATABASE: fixture.databaseName, LOCAL_KEYRING_JSON: JSON.stringify(keys),
      LOCAL_ADMIN_API: 'enabled', LOCAL_ADMIN_FIXTURES_JSON: JSON.stringify(localAdminFixtures),
      DATABASE_URL: 'PII_SENTINEL', PGOPTIONS: '-c invalid_setting=PII_SENTINEL', ...extra },
  });
  let stderr = ''; let stdout = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); }); child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  return { url: `http://127.0.0.1:${address.port}`, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, exited,
    async ready() {
      const signal = AbortSignal.timeout(10_000);
      while (!stderr.includes('"code":"SERVER_READY"')) {
        if (child.exitCode !== null) throw new Error('TEST_PROCESS_EXITED');
        await Promise.race([once(child.stderr, 'data', { signal }), exited.then(() => undefined)]);
      }
    },
    async stop(signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { return await exited; } finally { clearTimeout(timer); }
    },
    assertSafeLogs() {
      expect(stdout).toBe(''); expect(stderr).not.toContain('PII_SENTINEL'); expect(stderr).not.toContain(token);
      for (const line of stderr.trim().split('\n')) {
        const event: unknown = JSON.parse(line);
        expect(event).toMatchObject({ module: 'bootstrap' }); expect(Object.keys(event as object).sort()).toEqual(['code', 'module']);
      }
    },
  };
}
