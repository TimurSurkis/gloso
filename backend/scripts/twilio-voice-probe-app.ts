import { createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { ErrorRequestHandler, RequestHandler, Response } from 'express';
import { authenticateBearer } from '../src/http/admin-auth.js';

export const voiceProbePath = '/twilio/voice/probe';
export const streamProbePath = '/twilio/voice/stream';
export const sipProbePath = '/twilio/voice/sip';
export const toolsBindingProbePath = '/elevenlabs/tools/probe-binding';
export const toolsFinishProbePath = '/elevenlabs/tools/probe-finish';
export const toolsBindingHeader = 'x-gloso-probe-correlation';

export interface VoiceProbeConfig {
  readonly publicUrl: string;
  readonly authToken: string;
  readonly accountSid: string;
  readonly calledNumber: string;
  readonly toolsProbeToken?: string;
  readonly toolsFinish?: boolean;
}

const denial = '<?xml version="1.0" encoding="UTF-8"?>'
  + '<Response><Say language="pl-PL">To jest połączenie testowe Gloso. '
  + 'Asystent jest niedostępny.</Say><Hangup/></Response>';

export type ProbeEvent = 'VERIFIED_DENIAL' | 'SIGNATURE_MISSING_OR_INVALID' | 'SIGNATURE_MISMATCH'
  | 'ACCOUNT_SID_MISMATCH' | 'CALLED_NUMBER_MISMATCH' | 'CALL_SID_INVALID' | 'DIRECTION_NOT_INBOUND';
type CallbackTransportEvent = `${'STREAM' | 'SIP'}_CALLBACK_${'RECEIVED' | 'UNEXPECTED_URL' | 'UNEXPECTED_CONTENT_TYPE'}`;
type ToolsProbeEvent = 'TOOLS_BINDING_AUTH_REJECTED' | 'TOOLS_BINDING_HEADER_REJECTED';
export type FinishResult = 'ACCEPTED' | 'ALREADY_REQUESTED' | 'NOT_AVAILABLE' | 'OUTCOME_UNKNOWN';

export interface VoiceProbeExperiment {
  readonly callbackPath?: typeof streamProbePath | typeof sipProbePath;
  connect(callSid: string, from: string, isConnected: () => boolean): Promise<string | null>;
  observe(fields: ReadonlyMap<string, string>): boolean | Promise<boolean>;
  finishSipCall?(): Promise<void>;
  reconcileSipCall?(): Promise<void>;
  verifyToolsBinding?(correlation: string): boolean;
  finishFromTool?(): Promise<FinishResult>;
}

export function createTwilioVoiceProbe(config: VoiceProbeConfig,
  report: (event: ProbeEvent | CallbackTransportEvent | ToolsProbeEvent) => void,
  experiment?: VoiceProbeExperiment) {
  const app = express();
  app.disable('x-powered-by');
  app.enable('case sensitive routing');
  app.enable('strict routing');

  const formParser = express.raw({ type: 'application/x-www-form-urlencoded', limit: '16kb', inflate: false });
  const callbackPath = experiment?.callbackPath ?? streamProbePath;
  const callbackKind = callbackPath === sipProbePath ? 'SIP' : 'STREAM';
  const onlyForm = (path: string): RequestHandler => (req, res, next) => {
    if (req.originalUrl !== path) {
      if (path === callbackPath) report(`${callbackKind}_CALLBACK_UNEXPECTED_URL`);
      res.status(404).end(); return;
    }
    if (!req.is('application/x-www-form-urlencoded')) {
      if (path === callbackPath) report(`${callbackKind}_CALLBACK_UNEXPECTED_CONTENT_TYPE`);
      res.status(415).end(); return;
    }
    next();
  };
  const readSignedForm = (url: string, req: Parameters<RequestHandler>[0], res: Response) => {
    const reject = (event: Exclude<ProbeEvent, 'VERIFIED_DENIAL'>) => {
      report(event);
      res.status(403).end();
    };
    const signature = req.get('X-Twilio-Signature');
    if (!signature || !/^[A-Za-z0-9+/]{27}=$/.test(signature) || !Buffer.isBuffer(req.body)) {
      reject('SIGNATURE_MISSING_OR_INVALID'); return;
    }

    const form = new URLSearchParams(req.body.toString('utf8'));
    const fields = new Map(form);
    if (form.size !== fields.size) { res.status(400).end(); return; }

    // Twilio signs the configured public HTTPS URL and all form fields.
    // Never derive that URL from the tunnel's forwarded headers.
    const mac = createHmac('sha1', config.authToken).update(url);
    for (const name of [...fields.keys()].sort()) mac.update(name).update(fields.get(name)!);
    if (!timingSafeEqual(mac.digest(), Buffer.from(signature, 'base64'))) { reject('SIGNATURE_MISMATCH'); return; }
    if (fields.get('AccountSid') !== config.accountSid) { reject('ACCOUNT_SID_MISMATCH'); return; }
    return fields;
  };
  app.post(voiceProbePath, onlyForm(voiceProbePath), formParser, async (req, res) => {
    const fields = readSignedForm(config.publicUrl, req, res);
    if (!fields) return;
    const reject = (event: ProbeEvent) => { report(event); res.status(403).end(); };
    if (fields.get('To') !== config.calledNumber) { reject('CALLED_NUMBER_MISMATCH'); return; }
    const callSid = fields.get('CallSid') ?? '';
    if (!/^CA[a-fA-F0-9]{32}$/.test(callSid)) { reject('CALL_SID_INVALID'); return; }
    if (fields.get('Direction') !== 'inbound') { reject('DIRECTION_NOT_INBOUND'); return; }

    const twiml = await experiment?.connect(callSid, fields.get('From') ?? '', () => !res.destroyed);
    if (res.destroyed) return;
    if (!twiml) report('VERIFIED_DENIAL');
    res.set('Cache-Control', 'no-store').type('text/xml').send(twiml ?? denial);
  });

  if (experiment) {
    const callbackUrl = new URL(callbackPath, config.publicUrl).href;
    app.post(callbackPath, (_req, _res, next) => { report(`${callbackKind}_CALLBACK_RECEIVED`); next(); },
      onlyForm(callbackPath), formParser, async (req, res) => {
        const fields = readSignedForm(callbackUrl, req, res);
        if (fields) res.status(await experiment.observe(fields) ? 204 : 403).end();
      });
  }

  const { toolsProbeToken, toolsFinish } = config;
  const verifyToolsBinding = experiment?.verifyToolsBinding;
  const finishFromTool = experiment?.finishFromTool;
  if (toolsProbeToken && verifyToolsBinding && (!toolsFinish || finishFromTool)) {
    const path = toolsFinish ? toolsFinishProbePath : toolsBindingProbePath;
    const method = toolsFinish ? 'post' : 'get';
    app[method](path, async (req, res) => {
      if (req.method !== method.toUpperCase() || req.originalUrl !== path) { res.status(404).end(); return; }
      res.set('Cache-Control', 'no-store');
      const auth = req.headersDistinct.authorization;
      if (auth?.length !== 1 || !authenticateBearer(auth[0], [toolsProbeToken])) {
        report('TOOLS_BINDING_AUTH_REJECTED');
        res.status(403).end(); return;
      }
      const correlation = req.headersDistinct[toolsBindingHeader];
      if (correlation?.length !== 1 || !/^[0-9a-f]{64}$/.test(correlation[0] ?? '')) {
        report('TOOLS_BINDING_HEADER_REJECTED');
        res.status(403).end(); return;
      }
      if (!verifyToolsBinding(correlation[0]!)) { res.status(403).end(); return; }
      if (!toolsFinish || !finishFromTool) { res.json({ status: 'VERIFIED' }); return; }
      const status = await finishFromTool();
      res.status(status === 'NOT_AVAILABLE' ? 409 : 202).json({ status });
    });
  }

  app.use((_req, res) => { res.status(404).end(); });
  const rejectBodyError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.destroyed || res.headersSent) return;
    const status = (error as { status?: number }).status;
    res.status(status === 413 || status === 415 ? status : 400).end();
  };
  app.use(rejectBodyError);
  return app;
}
