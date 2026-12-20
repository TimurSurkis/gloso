import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Router } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { startContactDialogue, type ContactDialogueDependencies } from '../infrastructure/twilio-contact-dialogue.js';
import { trackTwilioStreamTiming, type StreamDetachReason } from '../infrastructure/twilio-stream-timing.js';
import { twilioCallSid, xmlAttribute } from '../infrastructure/twilio-voice-api.js';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import { TransportError } from './admin-transport.js';
import { signedTwilioForm, twilioInboundPath, type TwilioSignatureConfig } from './twilio-voice-routes.js';

export const twilioMediaPath = '/twilio/voice/media';
export const twilioMediaStatusPath = '/twilio/voice/media-status';
const streamSidSchema = z.string().regex(/^MZ[0-9a-f]{32}$/i);
const startMessage = z.object({
  event: z.literal('start'),
  streamSid: streamSidSchema,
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
const stopMessage = z.object({ stop: z.object({ accountSid: z.string(), callSid: z.string() }) });
const denial = '<Response><Hangup/></Response>';
const callbackTimestamp = z.iso.datetime({ offset: true });
const observationGraceMs = 60_000;

interface Admission {
  readonly call: CallContext;
  readonly allowedCountries: readonly string[] | null;
  readonly expiresAt: number;
}

interface StreamGrant {
  readonly admission: Admission;
  readonly expires: NodeJS.Timeout;
  readonly forget: NodeJS.Timeout;
  readonly name: string;
  readonly timing: ReturnType<typeof trackTwilioStreamTiming>;
  pending: { token: string; from: string | null; to: string } | null;
}

interface MediaStreamsDependencies extends ContactDialogueDependencies {
  readonly config: TwilioSignatureConfig;
  /** Checks freshness, maps the verified destination to a tenant, and checks admission. */
  readonly admit: (input: { callSid: string; to: string; from: string | null }) => Promise<Admission | null>;
}

/** Separate local composition for the mock rollout, with no SIP or time settlement. */
export function attachLocalTwilioMediaStreams(server: Server, deps: MediaStreamsDependencies) {
  if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'development') {
    throw new Error('LOCAL_MEDIA_STREAMS_ONLY');
  }
  const { config } = deps;
  const origin = new URL(config.TWILIO_PUBLIC_ORIGIN);
  if (origin.protocol !== 'https:' || origin.origin !== config.TWILIO_PUBLIC_ORIGIN || origin.port) {
    throw new Error('INVALID_TWILIO_PUBLIC_ORIGIN');
  }
  const mediaUrl = `wss://${origin.host}${twilioMediaPath}`;
  const signatures = [mediaUrl, origin.origin + twilioMediaPath].map((url) =>
    createHmac('sha1', config.TWILIO_AUTH_TOKEN).update(url).digest());
  const grants = new Map<string, StreamGrant>();
  const activeStreams = new Set<string>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const router = Router({ caseSensitive: true, strict: true });
  let closed = false;

  router.post(twilioInboundPath, async (req, res) => {
    try {
      const fields = await signedTwilioForm(req, res, config, twilioInboundPath);
      if (!fields) return;
      const callSid = fields.get('CallSid') ?? '';
      const to = fields.get('To') ?? '';
      if (!twilioCallSid.test(callSid) || !/^\+[1-9]\d{1,14}$/.test(to) || fields.get('Direction') !== 'inbound') {
        res.status(403).end(); return;
      }
      const rawFrom = fields.get('From') ?? '';
      const from = /^\+[1-9]\d{1,14}$/.test(rawFrom) ? rawFrom : null;
      let grant = grants.get(callSid);
      if (!grant && !closed && grants.size < 64) {
        const admission = await deps.admit({ callSid, to, from });
        if (res.destroyed) return;
        // A concurrent retry may have issued or consumed the grant during admission.
        grant = grants.get(callSid);
        if (!grant && !closed && grants.size < 64 && admission && admission.expiresAt > Date.now()) {
          const remaining = admission.expiresAt - Date.now();
          const expires = setTimeout(() => {
            const current = grants.get(callSid);
            if (current) current.pending = null;
          }, remaining);
          const forget = setTimeout(() => grants.delete(callSid), remaining + observationGraceMs);
          expires.unref();
          forget.unref();
          grant = { admission, expires, forget, name: `gloso-${randomBytes(16).toString('hex')}`,
            timing: trackTwilioStreamTiming(), pending: { token: randomBytes(32).toString('hex'), from, to } };
          grants.set(callSid, grant);
        }
      }
      if (closed || !grant?.pending || grant.admission.expiresAt <= Date.now()
        || grant.pending.to !== to || grant.pending.from !== from) {
        res.type('text/xml').send(denial); return;
      }
      res.type('text/xml').send(`<Response><Connect><Stream url="${xmlAttribute(mediaUrl)}" name="${grant.name}"`
        + ` statusCallback="${xmlAttribute(origin.origin + twilioMediaStatusPath)}" statusCallbackMethod="POST">`
        + `<Parameter name="streamGrant" value="${grant.pending.token}"/></Stream></Connect><Hangup/></Response>`);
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
      if (!grant || grant.name !== fields.get('StreamName') || Date.now() >= grant.admission.expiresAt + observationGraceMs) {
        res.status(403).end(); return;
      }
      const accepted = grant.timing.observe(sid, event, Date.parse(timestamp.data));
      res.status(accepted ? 204 : 409).end();
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.status(error instanceof TransportError ? error.status : 503).end();
    }
  });

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const header = req.headersDistinct['x-twilio-signature'];
    const signature = header?.length === 1 ? header[0] : undefined;
    if (closed || req.url !== twilioMediaPath || sockets.clients.size >= 32 || !signature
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
    let timing: StreamGrant['timing'] | undefined;
    let lastSequence = 0;
    let finished = false;
    let deadline = setTimeout(() => finish(1008), 5000);
    deadline.unref();

    function finish(code?: number, reason: StreamDetachReason = 'SOCKET_LOST') {
      if (finished) return;
      finished = true;
      timing?.detach(reason);
      clearTimeout(deadline);
      if (streamSid !== null) activeStreams.delete(streamSid);
      dialogue?.close();
      if (code !== undefined) socket.close(code);
    }
    socket.once('close', () => finish());
    socket.on('error', () => finish(1011, 'ERROR'));
    socket.on('message', (raw, binary) => {
      if (finished) return;
      if (binary) { finish(1008); return; }
      let message: unknown;
      try { message = JSON.parse(raw.toString()); }
      catch { finish(1008); return; }

      if (!connected) {
        connected = z.object({ event: z.literal('connected'), protocol: z.literal('Call'),
          version: z.literal('1.0.0') }).safeParse(message).success;
        if (!connected) finish(1008);
        return;
      }
      if (!dialogue) {
        const parsed = startMessage.safeParse(message);
        if (!parsed.success) { finish(1008); return; }
        const { start } = parsed.data;
        const grant = grants.get(start.callSid);
        if (!grant?.pending || grant.admission.expiresAt <= Date.now() ||
          start.accountSid !== config.TWILIO_ACCOUNT_SID || start.streamSid !== parsed.data.streamSid ||
          activeStreams.has(start.streamSid) || !timingSafeEqual(
            Buffer.from(grant.pending.token), Buffer.from(start.customParameters.streamGrant))) {
          finish(1008); return;
        }
        const { from } = grant.pending;
        grant.pending = null;
        streamSid = start.streamSid;
        callSid = start.callSid;
        timing = grant.timing;
        activeStreams.add(streamSid);
        clearTimeout(deadline);
        deadline = setTimeout(() => finish(1000, 'DEADLINE'), grant.admission.expiresAt - Date.now());
        deadline.unref();
        dialogue = startContactDialogue({
          call: grant.admission.call, streamSid, from, allowedCountries: grant.admission.allowedCountries, deps,
          onReady: () => grant.timing.bind(start.streamSid),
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
          // Closing <Connect><Stream> resumes the TwiML at <Hangup/>.
          end: () => finish(1000, 'LOCAL_HANGUP'),
          fail: () => finish(1011, 'ERROR'),
        });
        return;
      }

      const parsed = streamMessage.safeParse(message);
      if (!parsed.success || parsed.data.streamSid !== streamSid || parsed.data.sequenceNumber <= lastSequence) return;
      lastSequence = parsed.data.sequenceNumber;
      switch (parsed.data.event) {
        case 'media': {
          const media = inboundMedia.safeParse(message);
          if (!media.success) return;
          const frame = Buffer.from(media.data.media.payload, 'base64');
          if (frame.length > 0 && frame.length <= 1600) dialogue.media(frame);
          frame.fill(0);
          return;
        }
        case 'dtmf': dialogue.dtmf(message); return;
        case 'mark': {
          const mark = markMessage.safeParse(message);
          if (mark.success) dialogue.mark(mark.data.mark.name);
          return;
        }
        case 'stop': {
          const stop = stopMessage.safeParse(message);
          if (stop.success && stop.data.stop.callSid === callSid &&
            stop.data.stop.accountSid === config.TWILIO_ACCOUNT_SID) finish(1000, 'CALLER_STOP');
        }
      }
    });
  }

  return {
    router,
    streamTiming: (callSid: string) => grants.get(callSid)?.timing.snapshot() ?? null,
    close() {
      closed = true;
      server.off('upgrade', upgrade);
      for (const grant of grants.values()) {
        clearTimeout(grant.expires);
        clearTimeout(grant.forget);
      }
      grants.clear();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
    },
  };
}
