import { randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SaxesParser } from 'saxes';
import type { AdmitCall } from '../src/modules/calls/application/admit-call.js';
import { assertFreshAdmission } from '../src/modules/calls/domain/admission.js';
import { sipProbePath, streamProbePath } from './twilio-voice-probe-app.js';
import type { FinishResult, VoiceProbeConfig, VoiceProbeExperiment } from './twilio-voice-probe-app.js';
import { createSipObservation, sipTimeLimitSeconds } from './twilio-sip-observation.js';
import type { SipProbeConfig } from './twilio-sip-observation.js';
import { createTwilioCallMetadata } from './twilio-call-metadata.js';
import { xmlAttribute } from '../src/infrastructure/twilio-voice-api.js';

const pauseSeconds = 8;
const streamName = 'gloso-test';
const testWindowMs = 10 * 60_000;
const finishTwiml = '<Response><Say language="pl-PL">Dziękujemy za połączenie testowe.</Say><Hangup/></Response>';

export type ExperimentConfig = VoiceProbeConfig & { readonly callerNumber: string } & (
  | { readonly agentId: string; readonly apiKey: string; readonly sip?: never }
  | { readonly sip: SipProbeConfig }
);

export interface AnsweredSipCall {
  readonly callId: string;
  readonly startOwnerToken: string;
  readonly parentSid: string;
  readonly childSid: string;
  readonly answeredAt: number;
}

function probeIntroduction() {
  return '<?xml version="1.0" encoding="UTF-8"?><Response><Say language="pl-PL">Test połączenia Gloso.</Say>'
    + `<Pause length="${pauseSeconds}"/>`;
}

/** Rebuild only the expected Connect/Stream/Parameter instructions. Never
 * forward arbitrary provider TwiML, callbacks, or additional actions. */
export function withStreamObservation(xml: string, callbackUrl: string) {
  if (xml.length > 32_768) throw new Error('UNRECOGNIZED_TWIML');
  const invalid = () => { throw new Error('UNRECOGNIZED_TWIML'); };
  const stack: string[] = [];
  let streamUrl: URL | undefined;
  const parameters = new Map<string, string>();
  const parser = new SaxesParser();
  parser.on('doctype', invalid);
  parser.on('processinginstruction', invalid);
  parser.on('cdata', invalid);
  parser.on('text', (text) => { if (text.trim() !== '') invalid(); });
  parser.on('opentag', ({ name, attributes }) => {
    stack.push(name);
    switch (stack.join('/')) {
      case 'Response':
      case 'Response/Connect':
        if (Object.keys(attributes).length !== 0) invalid();
        return;
      case 'Response/Connect/Stream':
        if (streamUrl || !attributes.url || Object.keys(attributes).length !== 1) invalid();
        streamUrl = new URL(attributes.url!);
        if (streamUrl.protocol !== 'wss:' || streamUrl.hostname !== 'api.elevenlabs.io'
          || streamUrl.port || streamUrl.username || streamUrl.password || streamUrl.search || streamUrl.hash) invalid();
        return;
      case 'Response/Connect/Stream/Parameter':
        if (!attributes.name || attributes.value === undefined || parameters.has(attributes.name)
          || Object.keys(attributes).length !== 2) { invalid(); return; }
        parameters.set(attributes.name, attributes.value);
        return;
      default: invalid();
    }
  });
  parser.on('closetag', () => { stack.pop(); });
  parser.write(xml).close();
  if (!streamUrl) throw new Error('UNRECOGNIZED_TWIML');
  const children = [...parameters].map(([name, value]) =>
    `<Parameter name="${xmlAttribute(name)}" value="${xmlAttribute(value)}"/>`).join('');
  return probeIntroduction() + `<Connect><Stream url="${xmlAttribute(streamUrl.href)}" name="${streamName}"`
    + ` statusCallback="${xmlAttribute(callbackUrl)}" statusCallbackMethod="POST">${children}</Stream></Connect><Hangup/></Response>`;
}

export function createVoiceExperiment(config: ExperimentConfig, tenantId: string, admit: AdmitCall,
  report: (code: string) => void, fetchImpl: typeof fetch = fetch,
  onSipAnswered?: (call: AnsweredSipCall) => Promise<void>): VoiceProbeExperiment {
  const openedAt = Date.now();
  const endAt = openedAt + testWindowMs;
  let observedCall: { callSid: string; callId: string; startOwnerToken: string;
    streamSid?: string; startedAt?: number; stoppedAt?: number; reported?: boolean } | undefined;
  const callbackPath = config.sip ? sipProbePath : streamProbePath;
  const callbackUrl = new URL(callbackPath, config.publicUrl).href;
  let sipObservation: ReturnType<typeof createSipObservation> | undefined;
  let finishRequested = false;
  let metadataRequested = false;
  const verifyTools = Boolean(config.toolsProbeToken && config.sip && !config.sip.proxyHost);
  let toolsCorrelation: Buffer | undefined;
  const authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`;
  const callsUrl = `https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls`;
  const readCallMetadata = createTwilioCallMetadata(config, fetchImpl);

  async function redirectSipCall(): Promise<FinishResult> {
    if (finishRequested) return 'ALREADY_REQUESTED';
    if (!observedCall || !sipObservation?.isActive()) return 'NOT_AVAILABLE';

    // Reserve the one attempt before awaiting I/O. A timeout does not establish that Twilio rejected it.
    finishRequested = true;
    try {
      const response = await fetchImpl(`${callsUrl}/${observedCall.callSid}.json`, {
        method: 'POST', headers: { authorization }, body: new URLSearchParams({ Twiml: finishTwiml }),
        redirect: 'error', signal: AbortSignal.timeout(3_000),
      });
      await response.body?.cancel();
      report(response.ok ? 'SIP_FINISH_ACCEPTED' : `SIP_FINISH_HTTP_${response.status}`);
      return response.ok ? 'ACCEPTED' : 'OUTCOME_UNKNOWN';
    } catch {
      report('SIP_FINISH_OUTCOME_UNKNOWN');
      return 'OUTCOME_UNKNOWN';
    }
  }

  async function readCompletedTiming(sid: string, parentSid: string | null) {
    const call = await readCallMetadata(sid, parentSid);
    if (call?.status !== 'completed' || !Number.isFinite(call.start) || !Number.isFinite(call.end)
      || call.end < call.start || call.seconds === undefined) return undefined;
    return call;
  }

  async function compareFinishedLegs(parentSid: string, leg: { childSid: string; answeredAt: number; endedAt: number }) {
    // The parent can still be playing the farewell when the SIP callback arrives.
    for (const waitMs of [0, 5_000, 5_000]) {
      if (waitMs) await delay(waitMs, undefined, { ref: false });
      if (Date.now() >= endAt) break;
      const [parent, child] = await Promise.all([
        readCompletedTiming(parentSid, null).catch(() => undefined),
        readCompletedTiming(leg.childSid, parentSid).catch(() => undefined),
      ]);
      if (!parent || !child) continue;
      report(`SIP_METADATA_PARENT_SECONDS_${parent.seconds}`);
      report(`SIP_METADATA_CHILD_SECONDS_${child.seconds}`);
      report(`SIP_METADATA_BEFORE_ANSWER_SECONDS_${(leg.answeredAt - parent.start) / 1_000}`);
      report(`SIP_METADATA_AFTER_CHILD_END_SECONDS_${(parent.end - child.end) / 1_000}`);
      report(`SIP_METADATA_CHILD_END_VS_CALLBACK_SECONDS_${(child.end - leg.endedAt) / 1_000}`);
      return;
    }
    report('SIP_METADATA_COMPARISON_UNAVAILABLE');
  }

  return {
    callbackPath,
    async connect(callSid, from, isConnected) {
      if (from !== config.callerNumber || Date.now() >= endAt || observedCall) return null;
      try {
        const response = await fetchImpl(`${callsUrl}/${callSid}.json`,
          { headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(2_500) });
        if (!response.ok) {
          await response.body?.cancel();
          report(`CALL_LOOKUP_HTTP_${response.status}`); return null;
        }
        const call = await response.json() as { sid?: unknown; account_sid?: unknown; direction?: unknown;
          status?: unknown; date_created?: unknown; from?: unknown; to?: unknown };
        const createdAt = typeof call.date_created === 'string' ? new Date(call.date_created) : new Date(NaN);
        if (call.sid !== callSid || call.account_sid !== config.accountSid || call.direction !== 'inbound'
          || (call.status !== 'ringing' && call.status !== 'in-progress') || call.from !== from
          || call.to !== config.calledNumber || createdAt.getTime() < openedAt) {
          report('CALL_LOOKUP_NOT_FRESH_INBOUND'); return null;
        }
        assertFreshAdmission(createdAt, new Date());
        if (!isConnected() || Date.now() >= endAt) return null;

        // The AI segment does not yet exist. Use only the independently verified
        // incoming identity for admission; do not invent a lifecycle binding.
        const result = await admit.execute({ tenantId, providerProfileRef: 'twilio-ie1', providerIncomingIdentity: callSid });
        if (result.status !== 'ADMITTED') {
          report(result.status === 'REJECTED' ? `ADMISSION_${result.reason}` : result.status);
          return null;
        }
        if (!isConnected() || Date.now() >= endAt || Date.now() >= result.aiDeadlineAt.getTime()) return null;
        observedCall = { callSid, callId: result.callId, startOwnerToken: result.startOwnerToken };
        report('ADMITTED');
        if (config.sip) {
          if (Date.now() + pauseSeconds * 1_000 >= result.aiDeadlineAt.getTime()) return null;
          sipObservation = createSipObservation(callSid, Date.now(), endAt, report, config.sip.recoverSip);
          const { number, username, password, proxyHost, proxyPort } = config.sip;
          const targetHost = proxyHost ?? 'sip.rtc.elevenlabs.io';
          const targetPort = proxyPort ?? 5061;
          toolsCorrelation = verifyTools ? randomBytes(32) : undefined;
          const sipHeaders = toolsCorrelation ? `?x-gloso-probe-correlation=${toolsCorrelation.toString('hex')}` : '';
          report('SIP_TWIML_READY');
          return probeIntroduction() + '<Dial callerId="+12025550101" timeout="15"'
            + ` timeLimit="${sipTimeLimitSeconds}" record="do-not-record">`
            + `<Sip username="${xmlAttribute(username)}" password="${xmlAttribute(password)}"`
            + ` statusCallback="${xmlAttribute(callbackUrl)}" statusCallbackMethod="POST"`
            + ' statusCallbackEvent="initiated answered completed">'
            + `sip:${number}@${targetHost}:${targetPort};transport=tls;secure=true;region=ie1${sipHeaders}</Sip></Dial><Hangup/></Response>`;
        }
        const registered = await fetchImpl('https://api.elevenlabs.io/v1/convai/twilio/register-call', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'xi-api-key': config.apiKey },
          body: JSON.stringify({ agent_id: config.agentId, direction: 'inbound', from_number: '+12025550101',
            to_number: config.calledNumber,
            conversation_initiation_client_data: { conversation_config_override: { conversation: { max_duration_seconds: 180 } } } }),
          redirect: 'error', signal: AbortSignal.timeout(4_000),
        });
        if (!registered.ok) {
          await registered.body?.cancel();
          report(`REGISTER_HTTP_${registered.status}`); return null;
        }
        const xml: unknown = registered.headers.get('content-type')?.includes('application/json')
          ? await registered.json() : await registered.text();
        if (typeof xml !== 'string') { report('UNRECOGNIZED_TWIML'); return null; }
        let twiml: string;
        try { twiml = withStreamObservation(xml, callbackUrl); }
        catch { report('UNRECOGNIZED_TWIML'); return null; }
        if (!isConnected() || Date.now() + pauseSeconds * 1_000 >= result.aiDeadlineAt.getTime() || Date.now() >= endAt) return null;
        report('STREAM_TWIML_READY');
        return twiml;
      } catch {
        report('DEPENDENCY_OR_FRESHNESS_FAILURE');
        return null;
      }
    },
    async observe(fields) {
      if (config.sip) {
        if (!sipObservation) { report('SIP_CALLBACK_CALL_NOT_BOUND'); return false; }
        if (!sipObservation.observe(fields)) return false;
        if (onSipAnswered && observedCall && fields.get('CallStatus') === 'in-progress') {
          const leg = sipObservation.answeredLeg();
          if (!leg) return false;
          const { callId, startOwnerToken, callSid: parentSid } = observedCall;
          try { await onSipAnswered({ callId, startOwnerToken, parentSid, ...leg }); }
          catch { report('SIP_RESTART_BINDING_FAILED'); return false; }
        }
        if (config.toolsFinish && finishRequested && !metadataRequested && observedCall) {
          const leg = sipObservation.completedLeg();
          if (leg) {
            metadataRequested = true;
            void compareFinishedLegs(observedCall.callSid, leg);
          }
        }
        return true;
      }
      const call = observedCall;
      const reject = (reason: string): false => {
        report(`STREAM_CALLBACK_${reason}`);
        return false;
      };
      const sid = fields.get('StreamSid') ?? '';
      const event = fields.get('StreamEvent');
      const occurredAt = Date.parse(fields.get('Timestamp') ?? '');
      if (!call || Date.now() >= endAt || fields.get('CallSid') !== call.callSid) return reject('CALL_NOT_BOUND');
      if (fields.get('StreamName') !== streamName || !/^MZ[a-fA-F0-9]{32}$/.test(sid)
        || (call.streamSid !== undefined && call.streamSid !== sid)) return reject('STREAM_NOT_BOUND');
      if (!Number.isFinite(occurredAt) || occurredAt < openedAt - 1_000 || occurredAt > endAt)
        return reject('TIMESTAMP_INVALID');
      if (event !== 'stream-started' && event !== 'stream-stopped' && event !== 'stream-error')
        return reject('EVENT_INVALID');
      call.streamSid = sid;
      if (event === 'stream-error') { report('STREAM_ERROR'); return true; }
      const field = event === 'stream-started' ? 'startedAt' : 'stoppedAt';
      if (call[field] !== undefined) return call[field] === occurredAt || reject('CONFLICT');
      call[field] = occurredAt;
      report(event === 'stream-started' ? 'STREAM_STARTED' : 'STREAM_STOPPED');
      if (call.startedAt !== undefined && call.stoppedAt !== undefined && !call.reported) {
        call.reported = true;
        if (call.stoppedAt >= call.startedAt) {
          report(`STREAM_SECONDS_${Math.floor((call.stoppedAt - call.startedAt) / 1_000)}`);
        } else report('STREAM_TIMESTAMPS_INCONSISTENT');
      }
      return true;
    },
    ...(verifyTools && {
      verifyToolsBinding(correlation: string) {
        if (!toolsCorrelation || !/^[0-9a-f]{64}$/.test(correlation)
          || !timingSafeEqual(toolsCorrelation, Buffer.from(correlation, 'hex'))) {
          report('TOOLS_BINDING_MISMATCH');
          return false;
        }
        if (!sipObservation?.isActive()) {
          report('TOOLS_BINDING_INACTIVE');
          return false;
        }
        report('TOOLS_BINDING_VERIFIED');
        return true;
      },
    }),
    ...(verifyTools && config.toolsFinish && { finishFromTool: redirectSipCall }),
    ...(config.sip?.recoverSip && {
      async reconcileSipCall() {
        const leg = sipObservation?.answeredLeg();
        if (!leg || !observedCall || Date.now() >= endAt) { report('SIP_RECOVERY_NOT_AVAILABLE'); return; }
        const call = await readCallMetadata(leg.childSid, observedCall.callSid).catch(() => undefined);
        if (Date.now() >= endAt || !call) { report('SIP_RECOVERY_UNAVAILABLE'); return; }
        if (call.status === 'in-progress') { report('SIP_RECOVERY_ACTIVE'); return; }
        if (call.status !== 'completed') { report('SIP_RECOVERY_END_UNCONFIRMED'); return; }

        report('SIP_RECOVERY_ENDED');
        if (call.seconds === undefined) report('SIP_RECOVERY_DURATION_UNAVAILABLE');
        else report(`SIP_RECOVERY_CALL_SECONDS_${call.seconds}`);
        if (Number.isFinite(call.end) && call.end >= leg.answeredAt) {
          report(`SIP_RECOVERY_ANSWER_TO_END_SECONDS_${(call.end - leg.answeredAt) / 1_000}`);
        }
      },
    }),
    async finishSipCall() {
      if (!config.sip?.manualFinish || !sipObservation?.isActive() || finishRequested) {
        report('SIP_FINISH_NOT_AVAILABLE');
        return;
      }
      await redirectSipCall();
    },
  };
}
