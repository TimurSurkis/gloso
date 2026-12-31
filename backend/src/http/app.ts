import express from 'express';
import type { Router as ExpressRouter } from 'express';
import type { ErrorRequestHandler } from 'express';
import { assertLocalRuntime, mediaStreamsEnabled } from '../config.js';
import type { RuntimeConfig } from '../config.js';
import { authenticateAdmin } from './admin-auth.js';
import { adminRoutes } from './admin-routes.js';
import type { AdminActions } from './admin-routes.js';
import { AdminRateLimits } from './admin-transport.js';
import { toolsRoutes } from './tools-routes.js';
import type { RelayToolsDependencies, ToolsDependencies } from './tools-routes.js';
import { mockCallEventRoutes } from './mock-call-event-routes.js';
import type { MockCallEventsDependencies } from './mock-call-event-routes.js';
import { twilioVoiceRoutes } from './twilio-voice-routes.js';
import type { TwilioVoiceDependencies } from './twilio-voice-routes.js';

export interface AppDependencies {
  readonly config: RuntimeConfig;
  readonly isReady: () => boolean;
  readonly reportInternalError: () => void;
  readonly admin?: AdminActions;
  readonly tools?: ToolsDependencies | RelayToolsDependencies;
  readonly mockCallEvents?: MockCallEventsDependencies;
  readonly twilioVoice?: TwilioVoiceDependencies;
  /** Installed when the configuration explicitly enables the local Media Streams route. */
  readonly twilioMediaStreams?: ExpressRouter;
}

export function createApp(dependencies: AppDependencies): express.Express {
  assertLocalRuntime(dependencies.config.environment, dependencies.config.providerMode);
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', false);
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  app.set('query parser', false);
  const limits = new AdminRateLimits();

  app.use((request, response, next) => {
    // Express can otherwise turn a GET response into 304 for If-None-Match: *
    // even when automatic ETag generation is disabled.
    delete request.headers['if-none-match'];
    delete request.headers['if-modified-since'];
    response.set('Cache-Control', 'no-store');
    request.on('error', () => { /* No raw stream error may escape after an early response. */ });
    next();
  });

  app.use((request, response, next) => {
    if (!['/health/live', '/health/ready'].includes(request.path)) return next();
    if (request.method !== 'GET') {
      response.set('Allow', 'GET').status(405).json({ code: 'METHOD_NOT_ALLOWED' });
      return;
    }
    if (request.headers['transfer-encoding'] !== undefined
      || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
      response.status(400).json({ code: 'INVALID_REQUEST', invalid_fields: [{ field: 'body', code: 'INVALID_TYPE' }] });
      return;
    }
    if (request.url.includes('?')) {
      response.status(400).json({ code: 'INVALID_REQUEST', invalid_fields: [{ field: 'query', code: 'UNKNOWN_FIELDS' }] });
      return;
    }
    if (request.path === '/health/live') {
      response.json({ live: true });
    } else {
      const ready = dependencies.isReady();
      response.status(ready ? 200 : 503).json({ ready });
    }
  });

  // Shared Admin identity across both rotation tokens, never forwarded IPs.
  app.use('/admin', (request, response, next) => {
    const authorizationCount = request.rawHeaders.filter((value, index) =>
      index % 2 === 0 && value.toLowerCase() === 'authorization').length;
    const authenticated = authorizationCount === 1 && authenticateAdmin(request.headers.authorization, dependencies.config.adminTokens);
    const retry = limits.take(authenticated, request.socket.remoteAddress ?? 'unknown');
    if (retry !== null) { response.set('Retry-After', String(retry)).set('Connection', 'close').status(429).json({ code: 'RATE_LIMITED' }); return; }
    if (!authenticated) {
      response.set('Connection', 'close').status(401).json({ code: 'UNAUTHORIZED' });
      return;
    }
    next();
  });

  if (dependencies.admin !== undefined) app.use('/admin', adminRoutes(dependencies.admin, dependencies.isReady, dependencies.reportInternalError));
  if (dependencies.tools !== undefined) app.use(toolsRoutes(dependencies.tools));
  if (dependencies.config.providerMode === 'mock' && dependencies.mockCallEvents !== undefined && dependencies.config.mockCallEventsToken !== undefined) {
    app.use('/internal/test/calls', mockCallEventRoutes(dependencies.config.mockCallEventsToken, dependencies.mockCallEvents,
      dependencies.isReady, dependencies.reportInternalError));
  }
  if (dependencies.config.providerMode === 'twilio' && dependencies.twilioVoice !== undefined) {
    if (mediaStreamsEnabled(dependencies.twilioVoice.config)
      && dependencies.twilioMediaStreams !== undefined) app.use(dependencies.twilioMediaStreams);
    app.use(twilioVoiceRoutes(dependencies.twilioVoice, dependencies.isReady));
  }

  // No generic parser: only an authenticated, implemented route reads a body.
  app.use((_request, response) => {
    response.status(404).json({ code: 'NOT_FOUND' });
  });
  const onError: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    if (error instanceof URIError) {
      response.status(400).json({ code: 'INVALID_REQUEST', invalid_fields: [{ field: 'id', code: 'INVALID_FORMAT' }] }); return;
    }
    dependencies.reportInternalError();
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.status(500).json({ code: 'INTERNAL_ERROR' });
  };
  app.use(onError);
  return app;
}
