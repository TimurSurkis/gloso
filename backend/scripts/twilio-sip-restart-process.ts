import { fork } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Pool } from 'pg';
import { PgCallAdmissionRepository } from '../src/infrastructure/database/call-admission-repository.js';
import { registerAuditKey } from '../src/infrastructure/database/audit-budget.js';
import { KeyringSnapshot } from '../src/infrastructure/keyring.js';
import { fixtureAdmit, withAdmissionFixture } from '../tests/helpers/admission-fixtures.js';
import { temporaryPostgresPort } from '../tests/helpers/temporary-postgres.js';
import { createSipRestartLifecycle } from './twilio-sip-restart-lifecycle.js';
import { createVoiceExperiment } from './twilio-voice-experiment.js';
import type { ExperimentConfig } from './twilio-voice-experiment.js';
import type { VoiceProbeExperiment } from './twilio-voice-probe-app.js';

type Report = (code: string) => void;
interface WorkerInput {
  readonly role: 'serve' | 'reconcile';
  readonly socket: string;
  readonly database: string;
  readonly tenantId: string;
  readonly keyring: unknown;
}

export async function runSipRestartProbe(report: Report, signal: AbortSignal) {
  await withAdmissionFixture(async ({ makeTenant, fixture, client, config, keys }) => {
    if (signal.aborted) return;
    const tenantId = await makeTenant();
    await registerAuditKey(client, keys.writerId('audit'));
    if (signal.aborted) return;
    const socket = resolve(fixture.socketDirectory);
    const spawnWorker = (role: WorkerInput['role']) => {
      const child = fork(process.argv[1]!, ['--db-sip', '--restart-sip'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      const done = new Promise<number | null>((complete) => {
        child.once('error', () => complete(null));
        child.once('exit', complete);
      });
      const input: WorkerInput = { role, socket, database: fixture.databaseName, tenantId, keyring: config };
      child.send(input, (error) => { if (error) child.kill('SIGKILL'); });
      return { child, done };
    };

    let serving = true;
    let worker = spawnWorker('serve');
    const commands = createInterface({ input: process.stdin, terminal: false });
    const close = () => { commands.close(); worker.child.kill('SIGKILL'); };
    signal.addEventListener('abort', close, { once: true });
    const deadline = setTimeout(close, 10 * 60_000);
    void worker.done.then((code) => {
      if (serving && !signal.aborted) { report(`SIP_RESTART_WORKER_${code === 0 ? 'EXPIRED' : 'FAILED'}`); commands.close(); }
    });
    try {
      for await (const line of commands) {
        if (signal.aborted) break;
        const command = line.trim();
        if (command === 'stop' && serving) {
          const result = await client.query(`SELECT 1 FROM public.call_sessions WHERE tenant_id=$1
            AND provider_call_ref IS NOT NULL AND provider_ai_ref IS NOT NULL AND ai_state='ACTIVE'
            AND expires_at>clock_timestamp()`, [tenantId]);
          if (result.rowCount !== 1) { report('SIP_RESTART_BINDING_UNAVAILABLE'); continue; }
          serving = false;
          worker.child.kill('SIGKILL');
          await worker.done;
          report('SIP_RESTART_WORKER_STOPPED');
        } else if (command === 'reconcile' && !serving) {
          worker = spawnWorker('reconcile');
          if (await worker.done !== 0 && !signal.aborted) report('SIP_RESTART_RECONCILE_FAILED');
        } else if (command === 'reconcile') {
          report('SIP_RESTART_STOP_FIRST');
        }
      }
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', close);
      close();
      await worker.done;
    }
  });
}

export async function runSipRestartWorker(config: ExperimentConfig,
  serve: (experiment: VoiceProbeExperiment) => Promise<void>, report: Report) {
  if (!process.connected || process.env.NODE_ENV === 'production') throw new Error('RESTART_WORKER_UNAVAILABLE');
  const [{ role, socket, database, tenantId, keyring }] = await once(process, 'message', { signal: AbortSignal.timeout(5_000) }) as [WorkerInput];
  if (!/^gloso_test_[a-f0-9]{32}$/.test(database) || !/\/gloso-tests-[^/]+\/socket$/.test(socket)
    || (role !== 'serve' && role !== 'reconcile')) throw new Error('RESTART_WORKER_CONFIG');
  const keys = KeyringSnapshot.parse(JSON.stringify(keyring));
  const options = { host: socket, port: temporaryPostgresPort, database, user: 'gloso_test', password: '',
    ssl: false, max: 4, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 };
  const pool = new Pool(options);
  const budgetPool = new Pool(options);
  try {
    const lifecycle = createSipRestartLifecycle(config, tenantId, pool, budgetPool, keys, report);
    if (role === 'serve') {
      const admit = fixtureAdmit(pool, new PgCallAdmissionRepository(pool, keys));
      await serve(createVoiceExperiment(config, tenantId, admit, report, fetch, lifecycle.saveBinding));
    } else {
      await lifecycle.reconcile();
    }
  } finally {
    await Promise.all([pool.end(), budgetPool.end()]);
    if (process.connected) process.disconnect?.();
  }
}
