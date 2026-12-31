import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Router } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { TwilioVoiceConfig } from '../config.js';
import { startContactDialogue, type ContactDialogueDependencies } from '../infrastructure/twilio-contact-dialogue.js';
import { twilioInboundDtmf } from '../infrastructure/twilio-contact-input.js';
import type { CallLocalVoiceContext } from '../infrastructure/call-local-voice-action-port.js';
import { trackTwilioStreamTiming, type StreamDetachReason, type StreamFrameCheck } from '../infrastructure/twilio-stream-timing.js';
import { twilioCallSid, xmlAttribute } from '../infrastructure/twilio-voice-api.js';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import { TransportError } from './admin-transport.js';
import { signedTwilioForm, twilioInboundPath, twilioUnavailableTwiml, type TwilioSignatureConfig } from './twilio-voice-routes.js';

export const twilioMediaPath = '/twilio/voice/media';
export const twilioMediaStatusPath = '/twilio/voice/media-status';
export const twilioMediaEndedPath = '/twilio/voice/media-ended';
export const twilioMediaStreamLimits = Object.freeze({
  maxPendingGrants: 64,
  maxSockets: 32,
  handshakeTimeoutMs: 5_000,
  maxCallContextTtlMs: 180_000,
  terminalObservationGraceMs: 60_000,
});
const streamSidSchema = z.string().regex(/^MZ[0-9a-f]{32}$/i);
const startMessage = z.object({
  event: z.literal('start'),
  streamSid: streamSidSchema,
  sequenceNumber: z.string().regex(/^[1-9]\d{0,14}$/).transform(Number),
  start: z.object({
    accountSid: z.string(),
    callSid: z.string().regex(twilioCallSid),
    streamSid: streamSidSchema,
    tracks: z.tuple([z.literal('inbound')]),
    mediaFormat: z.object({ encoding: z.literal('audio/x-mulaw'), sampleRate: z.literal(8000), channels: z.literal(1) }),
    customParameters: z.object({ streamGrant: z.string().regex(/^[a-f0-9]{64}$/) }),
  }),
});
const streamMessage = z.object({
  event: z.string(),
  streamSid: streamSidSchema,
  sequenceNumber: z.string().regex(/^[1-9]\d{0,14}$/).transform(Number),
});
const inboundMedia = z.object({ media: z.object({
  track: z.literal('inbound'),
  payload: z.string().min(4).max(2136).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}) });
const markMessage = z.object({ mark: z.object({ name: z.string() }) });
const dtmfFrame = z.object({ dtmf: twilioInboundDtmf });
const stopMessage = z.object({ stop: z.object({ accountSid: z.string(), callSid: z.string() }) });
const hangupTwiml = '<Response><Hangup/></Response>';
const callbackTimestamp = z.iso.datetime({ offset: true });

interface Admission {
  readonly call: CallContext;
  readonly allowedCountries: readonly string[] | null;
  readonly expiresAt: number;
}

export interface MediaStreamTrustedContext extends CallLocalVoiceContext {
  /** A call-local one-shot gate for a future Calendar/Relay dispatch. */
}

interface StreamGrant {
  readonly admission: Admission;
  readonly expires: NodeJS.Timeout;
  readonly forget: NodeJS.Timeout;
  readonly name: string;
  readonly timing: ReturnType<typeof trackTwilioStreamTiming>;
  context: MediaStreamTrustedContext | null;
  socket: WebSocket | null;
  close: (() => void) | null;
  settlement: Promise<void> | null;
  terminalApplied: boolean;
  endedByGloso: boolean;
  readyApplied: boolean;
  providerEvidence: { streamSid: string | null; startedAt: number | null; stoppedAt: number | null; conflicted: boolean };
  pending: { token: string; from: string; to: string } | null;
}

export interface MediaStreamsDependencies extends ContactDialogueDependencies {
  readonly config: TwilioSignatureConfig & Pick<TwilioVoiceConfig, 'TWILIO_MEDIA_STREAMS_TEST_NUMBER'>;
  /** Checks signed From and To before admission. Only a verified call can request the Twilio fallback. */
  readonly admit: (input: { callSid: string; to: string; from: string }) => Promise<Admission | 'TWILIO_FALLBACK' | null>;
  readonly onReady?: (context: MediaStreamTrustedContext, occurredAt: Date,
    stream: { name: string; statusCallbackUrl: string }) => void | Promise<void>;
  readonly onUnconfirmedEnd?: (context: MediaStreamTrustedContext) => void | Promise<void>;
  readonly onStreamStopped?: (context: MediaStreamTrustedContext, occurredAt: Date) => void | Promise<void>;
}

/** Non-production Media Streams composition; missing proof remains unresolved. */
export function attachLocalTwilioMediaStreams(server: Server, deps: MediaStreamsDependencies,
  options?: { readonly statusCallbackOrigin?: 'https://gloso-media-status.invalid' }) {
  if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'development') {
    throw new Error('LOCAL_MEDIA_STREAMS_ONLY');
  }
  const { config } = deps;
  const origin = new URL(config.TWILIO_PUBLIC_ORIGIN);
  if (origin.protocol !== 'https:' || origin.origin !== config.TWILIO_PUBLIC_ORIGIN || origin.port) {
    throw new Error('INVALID_TWILIO_PUBLIC_ORIGIN');
  }
  const mediaUrl = `wss://${origin.host}${twilioMediaPath}`;
  const statusCallbackUrl = (options?.statusCallbackOrigin ?? origin.origin) + twilioMediaStatusPath;
  const signatures = [mediaUrl, origin.origin + twilioMediaPath].map((url) =>
    createHmac('sha1', config.TWILIO_AUTH_TOKEN).update(url).digest());
  const grants = new Map<string, StreamGrant>();
  const activeStreams = new Set<string>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const router = Router({ caseSensitive: true, strict: true });
  let closed = false;

  function forgetGrant(callSid: string, grant: StreamGrant) {
    clearTimeout(grant.expires);
    clearTimeout(grant.forget);
    grant.pending = null;
    grant.context = null;
    grant.socket = null;
    grant.close = null;
    grant.providerEvidence = { streamSid: null, startedAt: null, stoppedAt: null, conflicted: true };
    grant.timing.clear();
    if (grants.get(callSid) === grant) grants.delete(callSid);
  }

  async function settleIfProven(grant: StreamGrant) {
    if (grant.settlement !== null) return grant.settlement;
    const recordStop = deps.onStreamStopped;
    if (!recordStop) return; // A transport-only probe retains its timing observations until expiry.
    const evidence = grant.providerEvidence;
    const context = grant.context;
    if (!grant.readyApplied || grant.terminalApplied || evidence.conflicted || context === null || evidence.streamSid !== context.streamSid
      || evidence.startedAt === null || evidence.stoppedAt === null || evidence.stoppedAt < evidence.startedAt) return;
    const stoppedAt = new Date(evidence.stoppedAt);
    grant.settlement = (async () => {
      await recordStop(context, stoppedAt);
      grant.terminalApplied = true;
      if (grant.close !== null) grant.close();
      // An orderly end still needs a hangup-only reply when Twilio resumes TwiML.
      else if (!grant.endedByGloso) forgetGrant(context.callSid, grant);
    })();
    try {
      await grant.settlement;
    } finally {
      grant.settlement = null;
    }
  }

  router.post(twilioInboundPath, async (req, res, next) => {
    try {
      const fields = await signedTwilioForm(req, res, config, twilioInboundPath);
      if (!fields) return;
      const callSid = fields.get('CallSid') ?? '';
      const to = fields.get('To') ?? '';
      if (config.TWILIO_MEDIA_STREAMS_TEST_NUMBER !== undefined && to !== config.TWILIO_MEDIA_STREAMS_TEST_NUMBER) {
        next();
        return;
      }
      if (!twilioCallSid.test(callSid) || !/^\+[1-9]\d{1,14}$/.test(to) || fields.get('Direction') !== 'inbound') {
        res.status(403).end(); return;
      }
      const from = fields.get('From') ?? '';
      let grant = grants.get(callSid);
      if (!grant && !closed && grants.size < twilioMediaStreamLimits.maxPendingGrants) {
        const admission = await deps.admit({ callSid, to, from });
        if (res.destroyed) return;
        // A concurrent retry may have issued or consumed the grant during admission.
        grant = grants.get(callSid);
        if (admission === 'TWILIO_FALLBACK') {
          if (!grant) {
            // A failed primary webhook lets Twilio call its independent fallback URL.
            res.status(503).end();
            return;
          }
        } else if (!grant && !closed && grants.size < twilioMediaStreamLimits.maxPendingGrants
          && admission && admission.expiresAt > Date.now()) {
          const boundedAdmission: Admission = { ...admission, expiresAt: Math.min(admission.expiresAt,
            Date.now() + twilioMediaStreamLimits.maxCallContextTtlMs) };
          const remaining = boundedAdmission.expiresAt - Date.now();
          const expires = setTimeout(() => {
            const current = grants.get(callSid);
            if (current) current.pending = null;
          }, remaining);
          const forget = setTimeout(() => {
            const current = grants.get(callSid);
            if (current !== undefined) forgetGrant(callSid, current);
          }, remaining + twilioMediaStreamLimits.terminalObservationGraceMs);
          expires.unref();
          forget.unref();
          grant = { admission: boundedAdmission, expires, forget, name: `gloso-${randomBytes(16).toString('hex')}`,
            timing: trackTwilioStreamTiming(), context: null, socket: null, close: null,
            settlement: null, terminalApplied: false, endedByGloso: false, readyApplied: false,
            providerEvidence: { streamSid: null, startedAt: null, stoppedAt: null, conflicted: false },
            pending: { token: randomBytes(32).toString('hex'), from, to } };
          grants.set(callSid, grant);
        }
      }
      if (closed || !grant?.pending || grant.admission.expiresAt <= Date.now()
        || grant.pending.to !== to || grant.pending.from !== from) {
        res.type('text/xml').send(hangupTwiml); return;
      }
      res.type('text/xml').send(`<Response><Connect><Stream url="${xmlAttribute(mediaUrl)}" name="${grant.name}"`
        + ` statusCallback="${xmlAttribute(statusCallbackUrl)}" statusCallbackMethod="POST">`
        + `<Parameter name="streamGrant" value="${grant.pending.token}"/></Stream></Connect>`
        + `<Redirect method="POST">${xmlAttribute(origin.origin + twilioMediaEndedPath)}</Redirect></Response>`);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.status(error instanceof TransportError ? error.status : 503).end();
    }
  });

  router.post(twilioMediaEndedPath, async (req, res) => {
    try {
      const fields = await signedTwilioForm(req, res, config, twilioMediaEndedPath);
      if (!fields || res.destroyed) return;
      const callSid = fields.get('CallSid') ?? '';
      if (!twilioCallSid.test(callSid)) { res.status(403).end(); return; }
      const grant = grants.get(callSid);
      // Twilio resumed TwiML, so an unused grant must not let this call start a new stream.
      if (grant) grant.pending = null;
      res.type('text/xml').send(grant?.endedByGloso ? hangupTwiml : twilioUnavailableTwiml);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.status(error instanceof TransportError ? error.status : 503).end();
    }
  });

  router.post(twilioMediaStatusPath, async (req, res) => {
    try {
      const fields = await signedTwilioForm(req, res, config, twilioMediaStatusPath);
      if (!fields || res.destroyed) return;
      const callSid = fields.get('CallSid') ?? '';
      const sid = fields.get('StreamSid') ?? '';
      const event = fields.get('StreamEvent');
      const timestamp = callbackTimestamp.safeParse(fields.get('Timestamp'));
      if (!twilioCallSid.test(callSid) || !streamSidSchema.safeParse(sid).success || !timestamp.success
        || (event !== 'stream-started' && event !== 'stream-stopped' && event !== 'stream-error')) {
        res.status(400).end(); return;
      }
      const grant = grants.get(callSid);
      if (!grant || grant.terminalApplied || grant.name !== fields.get('StreamName')
        || Date.now() >= grant.admission.expiresAt + twilioMediaStreamLimits.terminalObservationGraceMs) {
        res.status(403).end(); return;
      }
      if (grant.context !== null && (grant.context.accountSid !== config.TWILIO_ACCOUNT_SID
        || grant.context.callSid !== callSid || grant.context.streamSid !== sid)) {
        grant.providerEvidence.conflicted = true;
        grant.socket?.close(1008);
        res.status(409).end(); return;
      }
      const occurredAt = Date.parse(timestamp.data);
      const accepted = grant.timing.observe(sid, event, occurredAt);
      const evidence = grant.providerEvidence;
      if (evidence.streamSid !== null && evidence.streamSid !== sid) evidence.conflicted = true;
      else {
        evidence.streamSid = sid;
        if (event === 'stream-error') evidence.conflicted = true;
        else {
          const key = event === 'stream-started' ? 'startedAt' : 'stoppedAt';
          if (evidence[key] !== null && evidence[key] !== occurredAt) evidence.conflicted = true;
          else evidence[key] = occurredAt;
        }
      }
      if (evidence.conflicted) grant.socket?.close(1008);
      try { await settleIfProven(grant); }
      catch { res.status(503).end(); return; }
      res.status(accepted && (!evidence.conflicted || event === 'stream-error') ? 204 : 409).end();
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.status(error instanceof TransportError ? error.status : 503).end();
    }
  });

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const header = req.headersDistinct['x-twilio-signature'];
    const signature = header?.length === 1 ? header[0] : undefined;
    if (closed || req.url !== twilioMediaPath || sockets.clients.size >= twilioMediaStreamLimits.maxSockets || !signature
      || !/^[A-Za-z0-9+/]{27}=$/.test(signature)
      || !signatures.some((expected) => timingSafeEqual(expected, Buffer.from(signature, 'base64')))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, attach);
  }
  server.on('upgrade', upgrade);

  function attach(socket: WebSocket) {
    let connected = false;
    let streamSid: string | null = null;
    let callSid: string | null = null;
    let dialogue: ReturnType<typeof startContactDialogue> | undefined;
    let trusted: MediaStreamTrustedContext | null = null;
    let activeGrant: StreamGrant | undefined;
    let timing: StreamGrant['timing'] | undefined;
    let lastSequence = 0;
    let finished = false;
    let deadline = setTimeout(() => rejectFrame('HANDSHAKE_TIMEOUT'), twilioMediaStreamLimits.handshakeTimeoutMs);
    deadline.unref();

    function finish(code?: number, reason: StreamDetachReason = 'SOCKET_LOST', rejectedCheck?: StreamFrameCheck,
      peerCode?: number) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      if (streamSid !== null) activeStreams.delete(streamSid);
      const context = trusted;
      try {
        timing?.detach(reason, { localCode: code ?? null, peerCode: peerCode ?? null, rejectedCheck: rejectedCheck ?? null });
        dialogue?.close();
        if (context !== null) {
          try {
            if (!activeGrant?.terminalApplied) {
              void Promise.resolve(deps.onUnconfirmedEnd?.(context)).catch(() => undefined);
            }
          }
          catch { /* Safe adapter failure; the DB gate remains unresolved. */ }
        }
      } finally {
        if (activeGrant !== undefined) {
          activeGrant.endedByGloso = reason === 'LOCAL_HANGUP' || reason === 'DEADLINE';
          activeGrant.socket = null;
          activeGrant.close = null;
          // Dialogue cleanup above releases the audio and contact. Keep the stream
          // identity and timing until the existing deadline for signed callbacks.
          if (context !== null && (closed || (!activeGrant.endedByGloso
            && (activeGrant.terminalApplied || activeGrant.providerEvidence.conflicted)))) {
            forgetGrant(context.callSid, activeGrant);
          }
          activeGrant = undefined;
        }
        trusted = null;
        dialogue = undefined;
        streamSid = null;
        callSid = null;
        timing = undefined;
        if (code !== undefined) socket.close(code);
      }
    }
    function rejectFrame(check: StreamFrameCheck) {
      finish(1008, 'PROTOCOL_REJECTED', check);
    }

    socket.once('close', (code) => finish(undefined, 'SOCKET_LOST', undefined, code));
    socket.on('error', () => finish(1011, 'ERROR'));
    socket.on('message', (raw, binary) => {
      if (finished) return;
      if (binary) { rejectFrame('BINARY'); return; }
      let message: unknown;
      try { message = JSON.parse(raw.toString()); }
      catch { rejectFrame('JSON'); return; }

      if (!connected) {
        connected = z.object({ event: z.literal('connected'), protocol: z.literal('Call'),
          version: z.literal('1.0.0') }).safeParse(message).success;
        if (!connected) rejectFrame('CONNECTED');
        return;
      }
      if (!dialogue) {
        const parsed = startMessage.safeParse(message);
        if (!parsed.success) { rejectFrame('START'); return; }
        const { start } = parsed.data;
        const grant = grants.get(start.callSid);
        if (!grant?.pending || grant.admission.expiresAt <= Date.now() ||
          grant.admission.call.binding !== start.callSid || start.accountSid !== config.TWILIO_ACCOUNT_SID
          || start.streamSid !== parsed.data.streamSid || grant.providerEvidence.conflicted
          || (grant.providerEvidence.streamSid !== null && grant.providerEvidence.streamSid !== start.streamSid) ||
          activeStreams.has(start.streamSid) || !timingSafeEqual(
            Buffer.from(grant.pending.token), Buffer.from(start.customParameters.streamGrant))) {
          rejectFrame('START_BINDING'); return;
        }
        const { from } = grant.pending;
        lastSequence = parsed.data.sequenceNumber;
        activeGrant = grant;
        grant.pending = null;
        grant.socket = socket;
        streamSid = start.streamSid;
        callSid = start.callSid;
        grant.close = () => finish(1000, 'CALLER_STOP');
        timing = grant.timing;
        timing.bind(start.streamSid);
        activeStreams.add(streamSid);
        clearTimeout(deadline);
        deadline = setTimeout(() => finish(1000, 'DEADLINE'),
          Math.min(grant.admission.expiresAt - Date.now(), twilioMediaStreamLimits.maxCallContextTtlMs));
        deadline.unref();
        const callAbort = new AbortController();
        let actionClaimed = false;
        const context = Object.freeze({ accountSid: config.TWILIO_ACCOUNT_SID, callSid: start.callSid,
          streamSid: start.streamSid, tenantId: grant.admission.call.tenantId,
          callId: grant.admission.call.callId, signal: callAbort.signal,
          claimExternalAction: () => {
             if (actionClaimed || callAbort.signal.aborted) return false;
            actionClaimed = true;
            return true;
          } });
        trusted = context;
        grant.context = context;
        try {
          dialogue = startContactDialogue({
          call: grant.admission.call, streamSid, from, allowedCountries: grant.admission.allowedCountries, deps,
          trustedContext: trusted,
          abortController: callAbort,
           onReady: async () => {
             await deps.onReady?.(context, new Date(), { name: grant.name, statusCallbackUrl });
             grant.readyApplied = true;
             await settleIfProven(grant);
             if (!context.signal.aborted) grant.timing.markReady();
          },
          play(audio, name) {
            if (finished || socket.readyState !== WebSocket.OPEN) return;
            if (audio.length === 0 || audio.length > 8000 * 20 || socket.bufferedAmount > 256_000) {
              finish(1011, 'ERROR'); return;
            }
            socket.send(JSON.stringify({ event: 'media', streamSid, media: { payload: audio.toString('base64') } }));
            socket.send(JSON.stringify({ event: 'mark', streamSid, mark: { name } }));
          },
          clear() {
            if (finished || socket.readyState !== WebSocket.OPEN) return;
            socket.send(JSON.stringify({ event: 'clear', streamSid }));
          },
          // Closing <Connect><Stream> resumes TwiML at the signed end route.
          end: () => finish(1000, 'LOCAL_HANGUP'),
          fail: () => finish(1011, 'ERROR'),
           reject: () => rejectFrame('DIALOGUE'),
          });
        } catch { finish(1011, 'ERROR'); return; }
        return;
      }

      // A second start is never a new stream for this socket, even when its
      // framing would otherwise be ignored as an ordinary sequence event.
      if (typeof message === 'object' && message !== null && 'event' in message
        && (message as { event?: unknown }).event === 'start') {
        rejectFrame('DUPLICATE_START');
        return;
      }

      if (typeof message === 'object' && message !== null && 'streamSid' in message
        && (message as { streamSid?: unknown }).streamSid !== streamSid) {
        rejectFrame('STREAM_ID');
        return;
      }

      const parsed = streamMessage.safeParse(message);
      if (!parsed.success) { rejectFrame('ENVELOPE'); return; }
      if (parsed.data.streamSid !== streamSid) { rejectFrame('STREAM_ID'); return; }
      if (parsed.data.sequenceNumber <= lastSequence) { rejectFrame('SEQUENCE'); return; }
      lastSequence = parsed.data.sequenceNumber;
      switch (parsed.data.event) {
        case 'media': {
          const media = inboundMedia.safeParse(message);
          if (!media.success) { rejectFrame('MEDIA'); return; }
          const frame = Buffer.from(media.data.media.payload, 'base64');
          try {
            if (frame.length === 0 || frame.length > 1600) rejectFrame('MEDIA_SIZE');
            else dialogue.media(frame);
          } catch { finish(1011, 'ERROR'); }
          finally { frame.fill(0); }
          return;
        }
        case 'dtmf':
          if (!dtmfFrame.safeParse(message).success) rejectFrame('DTMF');
          else {
            try { dialogue.dtmf(message); }
            catch { finish(1011, 'ERROR'); }
          }
          return;
        case 'mark': {
          const mark = markMessage.safeParse(message);
          if (!mark.success) rejectFrame('MARK');
          else {
            try { dialogue.mark(mark.data.mark.name); }
            catch { finish(1011, 'ERROR'); }
          }
          return;
        }
        case 'stop': {
          const stop = stopMessage.safeParse(message);
          if (!stop.success || stop.data.stop.callSid !== callSid
            || stop.data.stop.accountSid !== config.TWILIO_ACCOUNT_SID) rejectFrame('STOP');
          else finish(1000, 'CALLER_STOP');
          return;
        }
        default: rejectFrame('EVENT');
      }
    });
  }

  return {
    router,
    streamTiming(callSid: string) {
      const grant = grants.get(callSid);
      return grant && !grant.terminalApplied ? grant.timing.snapshot() : null;
    },
    close() {
      closed = true;
      server.off('upgrade', upgrade);
      for (const [callSid, grant] of grants) forgetGrant(callSid, grant);
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    },
  };
}
