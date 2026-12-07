import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { createTwilioVoiceProbe, voiceProbePath } from './twilio-voice-probe-app.js';
import type { VoiceProbeExperiment } from './twilio-voice-probe-app.js';
import { createVoiceExperiment } from './twilio-voice-experiment.js';
import { withAdmissionFixture } from '../tests/helpers/admission-fixtures.js';
import { runSipRestartProbe, runSipRestartWorker } from './twilio-sip-restart-process.js';

const host = '127.0.0.1';
const port = 4182;
const authToken = process.env.TWILIO_AUTH_TOKEN ?? '';
const accountSid = process.env.TWILIO_ACCOUNT_SID ?? '';
const calledNumber = process.env.TWILIO_VOICE_NUMBER ?? '';
const publicUrl = process.env.TWILIO_VOICE_PROBE_URL ?? '';
const parsedUrl = URL.canParse(publicUrl) ? new URL(publicUrl) : null;
const mode = process.argv[2];
const sipOption = process.argv[3];
const manualFinish = sipOption === '--manual-finish';
const recoverSip = sipOption === '--recover-sip';
const restartSip = sipOption === '--restart-sip';
const toolsFinish = sipOption === '--finish-tools';
const toolsProbe = sipOption === '--verify-tools' || toolsFinish;
const toolsProbeToken = process.env.ELEVENLABS_TOOLS_PROBE_TOKEN ?? '';
const databaseProbe = mode === '--db-deny' || mode === '--db-connect' || mode === '--db-sip';
const callerNumber = process.env.TWILIO_TEST_CALLER_NUMBER ?? '';
const agentId = process.env.ELEVENLABS_AGENT_ID ?? '';
const apiKey = process.env.ELEVENLABS_API_KEY ?? '';
const sipProxyHost = process.env.TWILIO_SIP_PROBE_PROXY_HOST;
const sipProxyPort = process.env.TWILIO_SIP_PROBE_PROXY_PORT;
const sip = {
  number: process.env.ELEVENLABS_SIP_NUMBER ?? '',
  username: process.env.ELEVENLABS_SIP_USERNAME ?? '',
  password: process.env.ELEVENLABS_SIP_PASSWORD ?? '',
  ...(sipProxyHost === undefined ? {} : { proxyHost: sipProxyHost }),
  ...(sipProxyPort === undefined ? {} : { proxyPort: Number(sipProxyPort) }),
  manualFinish,
  recoverSip: recoverSip || restartSip,
};

const invalidFields = [
  process.env.NODE_ENV === 'production' && 'NODE_ENV',
  !/^[a-fA-F0-9]{32}$/.test(authToken) && 'TWILIO_AUTH_TOKEN',
  !/^AC[a-fA-F0-9]{32}$/.test(accountSid) && 'TWILIO_ACCOUNT_SID',
  !/^\+[1-9]\d{1,14}$/.test(calledNumber) && 'TWILIO_VOICE_NUMBER',
  (parsedUrl?.protocol !== 'https:' || publicUrl !== `${parsedUrl.origin}${voiceProbePath}` || parsedUrl.port !== '')
    && 'TWILIO_VOICE_PROBE_URL',
  (mode !== undefined && !databaseProbe) && 'MODE',
  (process.argv.length > 4 || (sipOption !== undefined && (mode !== '--db-sip'
    || (!manualFinish && !toolsProbe && !recoverSip && !restartSip)
    || ((manualFinish || recoverSip || (restartSip && !process.send)) && !process.stdin.isTTY)
    || ((toolsProbe || recoverSip || restartSip) && sipProxyHost !== undefined))))
    && 'SIP_OPTION',
  (toolsProbe && !/^[0-9a-f]{64}$/.test(toolsProbeToken)) && 'ELEVENLABS_TOOLS_PROBE_TOKEN',
  (databaseProbe && !/^\+[1-9]\d{1,14}$/.test(callerNumber)) && 'TWILIO_TEST_CALLER_NUMBER',
  (mode === '--db-connect' && !/^agent_[a-zA-Z0-9]+$/.test(agentId)) && 'ELEVENLABS_AGENT_ID',
  (mode === '--db-connect' && (!apiKey || /\s/.test(apiKey))) && 'ELEVENLABS_API_KEY',
  (mode === '--db-sip' && !/^\+[1-9]\d{1,14}$/.test(sip.number)) && 'ELEVENLABS_SIP_NUMBER',
  (mode === '--db-sip' && !/^[A-Za-z0-9_.-]{1,64}$/.test(sip.username)) && 'ELEVENLABS_SIP_USERNAME',
  (mode === '--db-sip' && (!sip.password || /[\u0000-\u001f\ufffe\uffff]/u.test(sip.password)))
    && 'ELEVENLABS_SIP_PASSWORD',
  (sipProxyHost !== undefined && (mode !== '--db-sip' || sipProxyHost.length > 253
    || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(sipProxyHost)))
    && 'TWILIO_SIP_PROBE_PROXY_HOST',
  (sipProxyPort !== undefined && (!sipProxyHost || !/^[1-9]\d{0,4}$/.test(sipProxyPort) || Number(sipProxyPort) > 65535))
    && 'TWILIO_SIP_PROBE_PROXY_PORT',
].filter(Boolean);

if (invalidFields.length > 0) {
  process.stderr.write(`TWILIO_VOICE_PROBE_INVALID_CONFIG: ${invalidFields.join(', ')}\n`);
  process.exit(1);
}

const config = { publicUrl, authToken, accountSid, calledNumber, ...(toolsProbe ? { toolsProbeToken, toolsFinish } : {}) };
const report = (event: string) => { process.stdout.write(`TWILIO_VOICE_PROBE_${event}\n`); };
const shutdown = new AbortController();
const requestShutdown = () => { shutdown.abort(); };
process.on('SIGINT', requestShutdown);
process.on('SIGTERM', requestShutdown);
if (restartSip && process.send) process.once('disconnect', requestShutdown);

async function serve(experiment?: VoiceProbeExperiment) {
  if (shutdown.signal.aborted) return;
  const app = createTwilioVoiceProbe(config, report, experiment);
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000, connectionsCheckingInterval: 1_000 }, app);
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  shutdown.signal.addEventListener('abort', stop, { once: true });
  const deadline = experiment ? setTimeout(stop, 10 * 60_000) : undefined;
  const commands = manualFinish || recoverSip ? createInterface({ input: process.stdin, terminal: false }) : undefined;
  commands?.on('line', (line) => {
    if (shutdown.signal.aborted) return;
    if (manualFinish && line.trim() === 'finish') void experiment?.finishSipCall?.();
    if (recoverSip && line.trim() === 'reconcile') void experiment?.reconcileSipCall?.();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.once('close', resolve);
      server.listen(port, host, () => { report('READY'); });
    });
  } finally {
    commands?.close();
    clearTimeout(deadline);
    shutdown.signal.removeEventListener('abort', stop);
  }
}

try {
  if (restartSip) {
    if (process.send) await runSipRestartWorker({ ...config, callerNumber, sip }, serve, report);
    else await runSipRestartProbe(report, shutdown.signal);
  } else if (databaseProbe) {
    await withAdmissionFixture(async ({ makeTenant, admit }) => {
      const tenantId = await makeTenant({ admissionPaused: mode === '--db-deny' });
      const transport = mode === '--db-sip' ? { sip } : { agentId, apiKey };
      await serve(createVoiceExperiment({ ...config, callerNumber, ...transport }, tenantId, admit, report));
    });
  } else {
    await serve();
  }
} catch {
  process.stderr.write('TWILIO_VOICE_PROBE_START_FAILED\n');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', requestShutdown);
  process.off('SIGTERM', requestShutdown);
  process.off('disconnect', requestShutdown);
  if (restartSip && process.connected) process.disconnect?.();
}
