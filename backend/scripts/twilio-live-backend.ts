import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { readConfig } from '../src/config.js';
import { registerAuditKey } from '../src/infrastructure/database/audit-budget.js';
import { twilioVoiceProfile } from '../src/infrastructure/twilio-voice-api.js';
import { withAdmissionFixture } from '../tests/helpers/admission-fixtures.js';
import { temporaryPostgresPort } from '../tests/helpers/temporary-postgres.js';
import { createTwilioFaultListener } from './twilio-fault-listener.js';

// Local launcher for the ordinary backend. It only supplies a disposable tenant/DB;
// HTTP routes and background recovery are all composed by src/main.ts.
const stop = new AbortController();
const requestStop = () => stop.abort();
process.once('SIGINT', requestStop);
process.once('SIGTERM', requestStop);

try {
  const mode = process.argv[2];
  const faultTest = mode === '--fault-test';
  const inactivePilot = mode === '--inactive-pilot';
  const expiryTest = mode === '--pilot-expiry-test';
  const minutesTest = mode === '--pilot-minutes-test';
  if ((mode !== undefined && !faultTest && !inactivePilot && !expiryTest && !minutesTest) || process.argv.length > 3
    || ((faultTest || expiryTest) && !process.stdin.isTTY))
    throw new Error('TWILIO_LOCAL_ARGUMENTS_INVALID');
  const probeUrl = process.env.TWILIO_VOICE_PROBE_URL;
  const env = {
    NODE_ENV: process.env.NODE_ENV ?? 'development',
    PATH: process.env.PATH ?? '',
    PROVIDER_MODE: 'twilio',
    HTTP_PORT: process.env.HTTP_PORT ?? '4182',
    ADMIN_API_TOKEN: randomBytes(32).toString('hex'),
    TWILIO_PUBLIC_ORIGIN: process.env.TWILIO_PUBLIC_ORIGIN ?? (probeUrl && URL.canParse(probeUrl) ? new URL(probeUrl).origin : undefined),
    TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
    TWILIO_VOICE_NUMBER: process.env.TWILIO_VOICE_NUMBER,
    TWILIO_TEST_CALLER_NUMBER: process.env.TWILIO_TEST_CALLER_NUMBER,
    TWILIO_SECOND_TEST_CALLER_NUMBER: process.env.TWILIO_SECOND_TEST_CALLER_NUMBER,
    ELEVENLABS_SIP_USERNAME: process.env.ELEVENLABS_SIP_USERNAME,
    ELEVENLABS_SIP_PASSWORD: process.env.ELEVENLABS_SIP_PASSWORD,
    ELEVENLABS_TOOLS_TOKEN: process.env.ELEVENLABS_TOOLS_TOKEN ?? process.env.ELEVENLABS_TOOLS_PROBE_TOKEN,
  };
  const runtime = readConfig(env);
  const voice = runtime.twilioVoice!;
  await withAdmissionFixture(async ({ makeTenant, fixture, client, config, keys }) => {
    if (stop.signal.aborted) return;
    const tenantId = await makeTenant({
      pilot: inactivePilot ? 'NOT_ACTIVATED' : 'ACTIVE',
      usedMinutes: minutesTest ? 39 : 0,
    });
    await client.query('UPDATE public.tenant_config SET voice_phone=$1,voice_profile_ref=$2 WHERE tenant_id=$3',
      [voice.TWILIO_VOICE_NUMBER, twilioVoiceProfile, tenantId]);
    await registerAuditKey(client, keys.writerId('audit'));
    if (stop.signal.aborted) return;
    const url = new URL(`postgresql://gloso_test@127.0.0.1:${temporaryPostgresPort}/${fixture.databaseName}`);
    url.searchParams.set('host', resolve(fixture.socketDirectory));
    const report = (code: string) => process.stdout.write(`${code}\n`);
    const listener = faultTest ? await createTwilioFaultListener(runtime.port, report) : undefined;
    if (stop.signal.aborted) { await listener?.close(); return; }
    const backend = fork(resolve(import.meta.dirname, '../src/main.ts'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...env, HTTP_PORT: listener ? String(listener.backendPort) : env.HTTP_PORT,
        LOCAL_DATABASE_URL: url.href, LOCAL_CONFIRM_DATABASE: fixture.databaseName, LOCAL_KEYRING_JSON: JSON.stringify(config) } });
    const done = new Promise<number | null>((complete) => {
      backend.once('exit', complete);
      backend.once('error', () => complete(null));
    });
    let databaseDown = false;
    if (listener) client.on('error', () => { /* An intentional disconnect may emit an idle-client error. */ });
    const commands = process.stdin.isTTY ? createInterface({ input: process.stdin, terminal: false }) : undefined;
    commands?.on('line', (line) => {
      if (stop.signal.aborted) return;
      const command = line.trim();
      if (listener && !databaseDown && command === 'webhook-timeout') {
        listener.setFault('webhook-timeout');
        report('TWILIO_LOCAL_WEBHOOK_TIMEOUT_ARMED');
        return;
      }
      if (listener && !databaseDown && command === 'database-down') {
        databaseDown = true;
        // Hold inbound requests during shutdown so the next live call is only made after DB_DOWN.
        listener.setFault('webhook-timeout');
        void fixture.stop().then(() => {
          if (stop.signal.aborted) return;
          listener.setFault('database-down');
          report('TWILIO_LOCAL_DB_DOWN');
        }).catch(() => report('TWILIO_LOCAL_DB_STOP_FAILED'));
        return;
      }
      if (expiryTest && command === 'expire-pilot') {
        // Move only the disposable pilot's deadline; the ordinary backend still handles admission and settlement.
        void client.query(`UPDATE public.pilot_usage p SET ends_at=statement_timestamp()
          FROM public.call_gates g JOIN public.call_sessions s ON s.call_id=g.call_id AND s.tenant_id=g.tenant_id
          WHERE p.tenant_id=$1 AND g.tenant_id=p.tenant_id AND g.state='BUSY' AND s.ai_state='ACTIVE'
            AND s.expires_at>statement_timestamp() AND p.ends_at>statement_timestamp()`, [tenantId]).then(({ rowCount }) => {
          if (!stop.signal.aborted) report(rowCount === 1 ? 'TWILIO_LOCAL_PILOT_EXPIRED' : 'TWILIO_LOCAL_PILOT_EXPIRY_NOT_APPLIED');
        }).catch(() => { if (!stop.signal.aborted) report('TWILIO_LOCAL_PILOT_EXPIRY_FAILED'); });
        return;
      }
      if (command !== 'status') return;
      void client.query<{ state: string; used: string; gate: string }>(
        `SELECT g.state AS gate,p.used_minutes::text AS used,COALESCE(s.ai_state,'NONE') AS state
         FROM public.pilot_usage p JOIN public.call_gates g USING (tenant_id)
         LEFT JOIN LATERAL (SELECT ai_state FROM public.call_sessions WHERE tenant_id=p.tenant_id
           AND expires_at>clock_timestamp() AND ai_state<>'REJECTED' ORDER BY first_seen_at DESC LIMIT 1) s ON true
         WHERE p.tenant_id=$1`, [tenantId]).then(({ rows }) => {
        const row = rows[0];
        if (row && !stop.signal.aborted) process.stdout.write(
          `TWILIO_LOCAL_CALL_STATE_${row.state}\nTWILIO_LOCAL_GATE_${row.gate}\nTWILIO_LOCAL_USED_MINUTES_${row.used}\n`);
      }).catch(() => { if (!stop.signal.aborted) process.stderr.write('TWILIO_LOCAL_STATUS_UNAVAILABLE\n'); });
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const stopBackend = () => {
      backend.kill('SIGTERM');
      deadline = setTimeout(() => backend.kill('SIGKILL'), 5_000);
      deadline.unref();
    };
    stop.signal.addEventListener('abort', stopBackend, { once: true });
    try {
      const code = await done;
      if (databaseDown && !stop.signal.aborted) await once(stop.signal, 'abort');
      if (code !== 0 && !stop.signal.aborted) throw new Error('TWILIO_LOCAL_BACKEND_FAILED');
    } finally {
      commands?.close();
      await listener?.close();
      clearTimeout(deadline);
      stop.signal.removeEventListener('abort', stopBackend);
    }
  });
} catch {
  process.stderr.write('TWILIO_LOCAL_BACKEND_FAILED\n');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', requestStop);
  process.off('SIGTERM', requestStop);
}
