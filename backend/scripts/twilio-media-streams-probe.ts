import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { TwilioVoiceApi } from '../src/infrastructure/twilio-voice-api.js';
import { makeLocalContactSpeech } from './local-contact-speech.js';
import { createMediaStreamsProbe } from './twilio-media-streams-probe-app.js';

const stop = new AbortController();
const requestStop = () => stop.abort();
process.once('SIGINT', requestStop);
process.once('SIGTERM', requestStop);

try {
  const {
    NODE_ENV, TWILIO_PUBLIC_ORIGIN = '', TWILIO_ACCOUNT_SID = '', TWILIO_AUTH_TOKEN = '',
    TWILIO_VOICE_NUMBER = '', TWILIO_TEST_CALLER_NUMBER = '', HTTP_PORT = '4182',
    VOICE_WHISPER_SMALL_PORT = '8179', VOICE_PIPER_BIN = '', VOICE_PIPER_REPLY_MODEL = '',
  } = process.env;
  const publicUrl = URL.canParse(TWILIO_PUBLIC_ORIGIN) ? new URL(TWILIO_PUBLIC_ORIGIN) : null;
  const phone = /^\+[1-9]\d{1,14}$/;
  const port = Number(HTTP_PORT);
  const [mode, ...extraArgs] = process.argv.slice(2);
  const statusCallbacks = mode === '--reject-status-callbacks' ? 'reject'
    : mode === '--unreachable-status-callbacks' ? 'unreachable' : undefined;
  const delayReadiness = mode === '--delay-readiness';
  if ((NODE_ENV !== 'development' && NODE_ENV !== 'test') || extraArgs.length > 0
    || (mode !== undefined && !statusCallbacks && !delayReadiness)
    || publicUrl?.protocol !== 'https:' || publicUrl.origin !== TWILIO_PUBLIC_ORIGIN || publicUrl.port
    || !/^AC[a-f0-9]{32}$/i.test(TWILIO_ACCOUNT_SID) || !/^[a-f0-9]{32}$/i.test(TWILIO_AUTH_TOKEN)
    || !phone.test(TWILIO_VOICE_NUMBER) || !phone.test(TWILIO_TEST_CALLER_NUMBER)
    || !/^[1-9]\d{0,4}$/.test(HTTP_PORT) || port > 65_535) {
    throw new Error('MEDIA_STREAMS_PROBE_INVALID_CONFIG');
  }

  const speech = await makeLocalContactSpeech({
    whisperSmallPort: Number(VOICE_WHISPER_SMALL_PORT),
    piperBinary: VOICE_PIPER_BIN,
    piperModel: VOICE_PIPER_REPLY_MODEL,
  });
  const goodbye = await speech.synthesizeGoodbye(stop.signal);
  try {
    // A real local STT request verifies the engine before any signed call can be admitted.
    await speech.recognize(goodbye, stop.signal);
    if (!stop.signal.aborted) {
      const probe = createMediaStreamsProbe({
        config: { TWILIO_PUBLIC_ORIGIN, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN },
        calledNumber: TWILIO_VOICE_NUMBER,
        testCaller: TWILIO_TEST_CALLER_NUMBER,
        api: new TwilioVoiceApi(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN),
        speech,
        goodbye,
        ...(delayReadiness ? { readinessDelayMs: 5000 } : {}),
        ...(statusCallbacks === undefined ? {} : { statusCallbacks }),
      });
      const commands = process.stdin.isTTY ? createInterface({ input: process.stdin, terminal: false }) : undefined;
      commands?.on('line', (line) => {
        if (line.trim() === 'status') process.stdout.write(`${JSON.stringify(probe.status())}\n`);
        if (line.trim() === 'quit') requestStop();
      });
      try {
        const listening = once(probe.server, 'listening');
        probe.server.listen(port, '127.0.0.1');
        await listening;
        if (!stop.signal.aborted) {
          process.stdout.write(`MEDIA_STREAMS_PROBE_READY ${port}\n`);
          await once(stop.signal, 'abort');
        }
      } finally {
        commands?.close();
        await probe.close();
      }
    }
  } finally { goodbye.fill(0); }
} catch (error) {
  if (!stop.signal.aborted) {
    const code = error instanceof Error && error.message === 'MEDIA_STREAMS_PROBE_INVALID_CONFIG'
      ? 'MEDIA_STREAMS_PROBE_INVALID_CONFIG' : 'MEDIA_STREAMS_PROBE_FAILED';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
} finally {
  process.off('SIGINT', requestStop);
  process.off('SIGTERM', requestStop);
}
