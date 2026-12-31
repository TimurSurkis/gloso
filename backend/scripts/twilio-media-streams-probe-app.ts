import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { TransportError } from '../src/http/admin-transport.js';
import { attachLocalTwilioMediaStreams, twilioMediaStatusPath } from '../src/http/twilio-media-streams.js';
import { signedTwilioForm } from '../src/http/twilio-voice-routes.js';
import type { TwilioSignatureConfig } from '../src/http/twilio-voice-routes.js';
import type { ContactDialogueDependencies } from '../src/infrastructure/twilio-contact-dialogue.js';
import type { TwilioVoiceApi } from '../src/infrastructure/twilio-voice-api.js';
import { assertFreshAdmission } from '../src/modules/calls/domain/admission.js';

type Admit = Parameters<typeof attachLocalTwilioMediaStreams>[1]['admit'];
type Admission = Awaited<ReturnType<Admit>>;

/** A one-call transport probe, separate from the tenant and pilot lifecycle. */
export function createMediaStreamsProbe(input: {
  config: TwilioSignatureConfig;
  calledNumber: string;
  testCaller: string;
  api: Pick<TwilioVoiceApi, 'freshInbound'>;
  speech: Pick<ContactDialogueDependencies, 'recognize' | 'synthesize'>;
  goodbye: Buffer;
  readinessDelayMs?: number;
  statusCallbacks?: 'reject' | 'unreachable';
}) {
  const app = express();
  app.disable('x-powered-by');
  app.enable('case sensitive routing');
  app.enable('strict routing');
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000, connectionsCheckingInterval: 1000 }, app);

  let admittedSid: string | null = null;
  let pending: { callSid: string; admission: Promise<Admission> } | null = null;

  const admit: Admit = async ({ callSid, to, from }) => {
    if (to !== input.calledNumber || from !== input.testCaller || admittedSid !== null) return null;
    if (pending) return pending.callSid === callSid ? pending.admission : null;

    const admission = (async (): Promise<Admission> => {
      const occurredAt = await input.api.freshInbound(callSid, from, to);
      if (!occurredAt) return null;
      const now = new Date();
      try { assertFreshAdmission(occurredAt, now); }
      catch { return null; }
      admittedSid = callSid;
      return { call: { tenantId: 'media-streams-probe', callId: randomUUID(), binding: callSid },
        allowedCountries: null, expiresAt: now.getTime() + 180_000 };
    })();
    pending = { callSid, admission };
    try { return await admission; }
    finally { pending = null; }
  };

  const { readinessDelayMs } = input;
  const media = attachLocalTwilioMediaStreams(server, {
    config: input.config,
    admit,
    ...input.speech,
    ...(readinessDelayMs === undefined ? {} : {
      onReady: ({ signal }) => delay(readinessDelayMs, undefined, { signal }),
    } satisfies Pick<Parameters<typeof attachLocalTwilioMediaStreams>[1], 'onReady'>),
    async onContactReady() { return { goodbye: Buffer.from(input.goodbye) }; },
  }, input.statusCallbacks === 'unreachable' ? { statusCallbackOrigin: 'https://gloso-media-status.invalid' } : undefined);
  app.get('/health/ready', (_req, res) => res.status(204).end());
  if (input.statusCallbacks === 'reject') {
    app.post(twilioMediaStatusPath, async (req, res) => {
      try {
        const fields = await signedTwilioForm(req, res, input.config, twilioMediaStatusPath);
        if (fields && !res.destroyed) {
          res.status(admittedSid !== null && fields.get('CallSid') === admittedSid ? 503 : 403).end();
        }
      } catch (error) {
        if (!res.headersSent && !res.destroyed) res.status(error instanceof TransportError ? error.status : 503).end();
      }
    });
  }
  app.use(media.router);

  return {
    server,
    status() {
      if (admittedSid === null) return { state: pending ? 'VERIFYING' : 'WAITING_FOR_CALL' };
      const timing = media.streamTiming(admittedSid);
      if (!timing) return { state: 'OBSERVATION_UNAVAILABLE' };
      const { state, localReadyAt, localDetachedAt, detachReason, socketClose,
        twilioStartedAt, twilioStartReceivedBeforeReady, twilioStoppedAt, twilioReportedError } = timing;
      return {
        state,
        detachReason,
        socketClose,
        localReady: localReadyAt !== null,
        localDetached: localDetachedAt !== null,
        twilioStarted: twilioStartedAt !== null,
        twilioStartReceivedBeforeReady,
        twilioStopped: twilioStoppedAt !== null,
        twilioReportedError,
        providerStartToLocalReadyMs: state !== 'CONFLICT' && twilioStartedAt !== null && localReadyAt !== null
          ? localReadyAt - twilioStartedAt : null,
        localDetachToProviderStopMs: state !== 'CONFLICT' && twilioStoppedAt !== null && localDetachedAt !== null
          ? twilioStoppedAt - localDetachedAt : null,
      };
    },
    close() {
      media.close();
      return new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    },
  };
}
