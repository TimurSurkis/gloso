import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { assertLocalRuntime } from '../config.js';
import type { RuntimeConfig } from '../config.js';
import { authenticateAdmin } from './admin-auth.js';

export interface AppDependencies {
  readonly config: RuntimeConfig;
  readonly isReady: () => boolean;
  readonly reportInternalError: () => void;
}

export function createApp(dependencies: AppDependencies): express.Express {
  assertLocalRuntime(dependencies.config.environment, dependencies.config.providerMode);
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', false);

  app.use((request, response, next) => {
    // Express can otherwise turn a GET response into 304 for If-None-Match: *
    // even when automatic ETag generation is disabled.
    delete request.headers['if-none-match'];
    delete request.headers['if-modified-since'];
    response.set('Cache-Control', 'no-store');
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

  // Boundary only: business routes do not exist yet. No mock success responses.
  app.use('/admin', (request, response, next) => {
    const authorizationCount = request.rawHeaders.filter((value, index) =>
      index % 2 === 0 && value.toLowerCase() === 'authorization').length;
    if (authorizationCount !== 1
      || !authenticateAdmin(request.headers.authorization, dependencies.config.adminTokens)) {
      response.status(401).json({ code: 'UNAUTHORIZED' });
      return;
    }
    next();
  });

  // No generic body parser: neither health nor an unimplemented route processes PII.
  app.use((_request, response) => {
    response.status(404).json({ code: 'NOT_FOUND' });
  });
  const onError: ErrorRequestHandler = (_error, _request, response, _next) => {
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
