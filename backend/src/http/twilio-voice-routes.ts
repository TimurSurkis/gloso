import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Request, Response } from 'express';
import type { TwilioVoiceConfig } from '../config.js';
import type { PgTwilioVoiceRepository } from '../infrastructure/database/twilio-voice-repository.js';
import type { TransportVerifier } from '../infrastructure/pg-call-context-resolver.js';
import { twilioCallSid, twilioVoiceProfile, xmlAttribute } from '../infrastructure/twilio-voice-api.js';
import type { TwilioVoiceApi } from '../infrastructure/twilio-voice-api.js';
import type { AdmitCall } from '../modules/calls/application/admit-call.js';
import { AdmissionError } from '../modules/calls/domain/admission.js';
import type { ApplyAiFacts } from '../modules/calls/application/apply-ai-facts.js';
import type { EncryptionPermit } from '../modules/audit/application/ports.js';
import { authenticateBearer } from './admin-auth.js';
import { readBoundedBody, readAdminJson, TransportError } from './admin-transport.js';

export const twilioInboundPath = '/twilio/voice/inbound';
export const twilioProgressPath = '/twilio/voice/sip-progress';
export const toolsFinishPath = '/tools/finish_call';
export const twilioUnavailableTwiml = '<Response><Say language="pl-PL" voice="Polly.Ewa">Asystent jest teraz niedostępny. Prosimy spróbować później.</Say><Hangup/></Response>';
const busyDenial = '<Response><Say language="pl-PL" voice="Polly.Ewa">Asystent prowadzi teraz inną rozmowę. Prosimy zadzwonić ponownie za chwilę.</Say><Hangup/></Response>';
const terminal = new Set(['completed', 'busy', 'canceled', 'failed', 'no-answer']);

export function twilioToolTransportVerifier(token: string | undefined,
  repository: Pick<PgTwilioVoiceRepository, 'verifyConnectedTool'>): TransportVerifier {
  return async ({ authorization, sipCorrelation }) => {
    if (token === undefined || sipCorrelation === undefined || !authenticateBearer(authorization ?? undefined, [token])) return null;
    const callId = await repository.verifyConnectedTool(sipCorrelation);
    return callId === null ? null : { callId, providerProfileRef: twilioVoiceProfile };
  };
}

export interface TwilioVoiceDependencies {
  readonly config: Readonly<TwilioVoiceConfig>;
  readonly api: Pick<TwilioVoiceApi, 'freshInbound' | 'inspect' | 'finish'>;
  readonly repository: Pick<PgTwilioVoiceRepository, 'tenantForNumber' | 'bindProgress' | 'issueCorrelation' | 'authorizeFinish'>;
  readonly admit: Pick<AdmitCall, 'execute'>;
  readonly apply: Pick<ApplyAiFacts, 'execute'>;
  readonly reserve: () => Promise<EncryptionPermit>;
}

const available = (response: Response) => !response.headersSent && !response.destroyed;
const unavailable = (response: Response) => response.set('Connection', 'close').status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' });
function failure(response: Response, error: unknown) {
  if (!available(response)) return;
  if (error instanceof TransportError) {
    response.set('Connection', 'close').status(error.status).json({ code: error.code });
  } else unavailable(response);
}

export type TwilioSignatureConfig = Pick<TwilioVoiceConfig,
  'TWILIO_PUBLIC_ORIGIN' | 'TWILIO_AUTH_TOKEN' | 'TWILIO_ACCOUNT_SID'>;

// Both inbound routers share the same signed POST in the two-number test configuration.
const verifiedInbound = new WeakMap<Request, { config: TwilioSignatureConfig; fields: ReadonlyMap<string, string> }>();

export async function signedTwilioForm(req: Request, res: Response, config: TwilioSignatureConfig,
  path: string): Promise<ReadonlyMap<string, string> | null> {
  if (req.originalUrl !== path) { res.status(404).end(); return null; }
  if (path === twilioInboundPath) {
    const verified = verifiedInbound.get(req);
    if (verified?.config === config) return verified.fields;
  }
  const signatures = req.headersDistinct['x-twilio-signature'];
  const signature = signatures?.length === 1 ? signatures[0] : undefined;
  if (!signature || !/^[A-Za-z0-9+/]{27}=$/.test(signature)) { res.status(403).end(); return null; }
  if (!req.is('application/x-www-form-urlencoded') || req.headers['content-encoding'] !== undefined) {
    res.status(415).end(); return null;
  }
  const bytes = await readBoundedBody(req, 16_384);
  try {
    const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    try { decodeURIComponent(body.replaceAll('+', ' ')); }
    catch { res.status(400).end(); return null; }
    const params = new URLSearchParams(body);
    const fields = new Map(params);
    if (fields.size !== params.size) { res.status(400).end(); return null; }
    const hmac = createHmac('sha1', config.TWILIO_AUTH_TOKEN).update(config.TWILIO_PUBLIC_ORIGIN + path);
    for (const name of [...fields.keys()].sort()) hmac.update(name).update(fields.get(name)!);
    if (!timingSafeEqual(hmac.digest(), Buffer.from(signature, 'base64')) || fields.get('AccountSid') !== config.TWILIO_ACCOUNT_SID) {
      res.status(403).end(); return null;
    }
    if (path === twilioInboundPath) verifiedInbound.set(req, { config, fields });
    return fields;
  } catch {
    res.status(400).end();
    return null;
  } finally { bytes.fill(0); }
}

type SipVoiceConfig = Readonly<TwilioVoiceConfig & {
  voiceRuntime: 'sip';
  ELEVENLABS_SIP_USERNAME: string;
  ELEVENLABS_SIP_PASSWORD: string;
  ELEVENLABS_TOOLS_TOKEN: string;
}>;

function isSipVoiceConfig(config: Readonly<TwilioVoiceConfig>): config is SipVoiceConfig {
  return config.voiceRuntime === 'sip' && config.ELEVENLABS_SIP_USERNAME !== undefined
    && config.ELEVENLABS_SIP_PASSWORD !== undefined && config.ELEVENLABS_TOOLS_TOKEN !== undefined;
}

function dialTwiml(config: SipVoiceConfig, correlation: string, seconds: number) {
  // Use the verified destination's test trunk; never send the actual caller ID to SIP.
  return `<Response><Dial callerId="+12025550101" timeout="15" timeLimit="${seconds}" record="do-not-record">`
    + `<Sip username="${xmlAttribute(config.ELEVENLABS_SIP_USERNAME)}" password="${xmlAttribute(config.ELEVENLABS_SIP_PASSWORD)}"`
    + ` statusCallback="${xmlAttribute(config.TWILIO_PUBLIC_ORIGIN + twilioProgressPath)}" statusCallbackMethod="POST"`
    + ' statusCallbackEvent="initiated answered completed">'
    + `sip:${config.TWILIO_VOICE_NUMBER}@sip.rtc.elevenlabs.io:5061;transport=tls;secure=true;region=ie1`
    + `?x-gloso-probe-correlation=${xmlAttribute(correlation)}</Sip></Dial><Hangup/></Response>`;
}

export function twilioVoiceRoutes(deps: TwilioVoiceDependencies, isReady: () => boolean) {
  const router = Router({ caseSensitive: true, strict: true });
  const { config, api, repository, admit, apply, reserve } = deps;
  router.post(twilioInboundPath, async (req, res) => {
    // Independent fallback in Twilio can take over on 503 without starting AI.
    const timer = setTimeout(() => { if (available(res)) unavailable(res); }, 6_000);
    timer.unref();
    try {
      if (!isSipVoiceConfig(config)) { unavailable(res); return; }
      const fields = await signedTwilioForm(req, res, config, twilioInboundPath);
      if (!fields || !available(res)) return;
      const sid = fields.get('CallSid') ?? '';
      const from = fields.get('From') ?? '';
      const to = fields.get('To') ?? '';
      const needsMediaStreams = to === config.TWILIO_MEDIA_STREAMS_TEST_NUMBER;
      if (!twilioCallSid.test(sid) || fields.get('Direction') !== 'inbound'
        || (to !== config.TWILIO_VOICE_NUMBER && !needsMediaStreams)) {
        res.status(403).end(); return;
      }
      if (from !== config.TWILIO_TEST_CALLER_NUMBER && from !== config.TWILIO_SECOND_TEST_CALLER_NUMBER) {
        res.type('text/xml').send(twilioUnavailableTwiml); return;
      }
      if (needsMediaStreams) { unavailable(res); return; }
      if (!isReady()) { unavailable(res); return; }
      const occurredAt = await api.freshInbound(sid, from, to);
      if (!available(res)) return;
      if (!occurredAt) { unavailable(res); return; }
      const tenantId = await repository.tenantForNumber(to);
      if (!available(res)) return;
      if (!tenantId) { res.type('text/xml').send(twilioUnavailableTwiml); return; }
      const binding = { profileRef: twilioVoiceProfile, callRef: sid, aiRef: null };
      const result = await admit.execute({ tenantId, providerProfileRef: twilioVoiceProfile, providerIncomingIdentity: sid },
        { binding, occurredAt, expectedVoiceNumber: to, voiceRuntime: 'sip' });
      if (!available(res)) return;
      if (result.status === 'DEPENDENCY_UNAVAILABLE') { unavailable(res); return; }
      if (result.status !== 'ADMITTED') {
        res.type('text/xml').send(result.status === 'REJECTED' && result.reason === 'AI_BUSY' ? busyDenial : twilioUnavailableTwiml);
        return;
      }
      const correlation = await repository.issueCorrelation(result.callId, result.startOwnerToken);
      if (!available(res)) return;
      if (!correlation) { unavailable(res); return; }
      res.type('text/xml').send(dialTwiml(config, correlation, result.maxAiSeconds));
    } catch (error) {
      if (error instanceof AdmissionError && error.code === 'ADMISSION_STALE' && available(res)) {
        res.type('text/xml').send(twilioUnavailableTwiml);
      }
      else failure(res, error);
    } finally { clearTimeout(timer); }
  });

  router.post(twilioProgressPath, async (req, res) => {
    try {
      if (!isSipVoiceConfig(config)) { unavailable(res); return; }
      const fields = await signedTwilioForm(req, res, config, twilioProgressPath);
      if (!fields || !available(res)) return;
      if (!isReady()) { unavailable(res); return; }
      const parent = fields.get('ParentCallSid') ?? '';
      const child = fields.get('CallSid') ?? '';
      const status = fields.get('CallStatus') ?? '';
      const occurredAt = new Date(fields.get('Timestamp') ?? '');
      if (!twilioCallSid.test(parent) || !twilioCallSid.test(child) || parent === child || !Number.isFinite(occurredAt.getTime())
        || fields.get('CallbackSource') !== 'call-progress-events' || !/^\d{1,6}$/.test(fields.get('SequenceNumber') ?? '')
        || (status !== 'initiated' && status !== 'in-progress' && !terminal.has(status))) {
        res.status(400).end(); return;
      }
      const call = await repository.bindProgress(parent, child, occurredAt);
      if (!call) { res.status(403).end(); return; }
      const { binding, tenantId, callId } = call;
      if (status === 'in-progress') {
        await apply.execute({ tenantId, callId }, { type: 'CONNECTED', startedAt: occurredAt }, await reserve(), binding);
      } else if (terminal.has(status)) {
        // A terminal callback is a hint to reconcile the independently bound child, not settlement by itself.
        const observation = await api.inspect(binding);
        if (observation.state === 'ENDED') {
          const { state: _state, ...facts } = observation;
          await apply.execute({ tenantId, callId }, { type: 'ENDED', ...facts }, await reserve(), binding);
        }
      }
      res.status(204).end();
    } catch (error) { failure(res, error); }
  });

  router.post(toolsFinishPath, async (req, res) => {
    try {
      if (!isSipVoiceConfig(config)) { unavailable(res); return; }
      if (req.originalUrl !== toolsFinishPath) { res.status(404).end(); return; }
      const auth = req.headersDistinct.authorization;
      const correlation = req.headersDistinct['x-gloso-probe-correlation'];
      if (config.ELEVENLABS_TOOLS_TOKEN === undefined || auth?.length !== 1
        || !authenticateBearer(auth[0], [config.ELEVENLABS_TOOLS_TOKEN]) || correlation?.length !== 1) {
        res.set('Connection', 'close').status(403).json({ code: 'FORBIDDEN' }); return;
      }
      if (!isReady()) { unavailable(res); return; }
      const body = await readAdminJson(req, 1024);
      if (Object.keys(body).length !== 1 || body.action !== 'finish') {
        res.status(400).json({ code: 'INVALID_REQUEST' }); return;
      }
      const result = await repository.authorizeFinish(correlation[0]!);
      if (result.outcome === 'AUTHORIZED') {
        res.status(202).json({ status: await api.finish(result.parentSid) }); return;
      }
      if (result.outcome === 'ALREADY_REQUESTED') { res.status(202).json({ status: result.outcome }); return; }
      res.status(result.outcome === 'FORBIDDEN' ? 403 : 409).json({ code: result.outcome });
    } catch (error) { failure(res, error); }
  });
  return router;
}
