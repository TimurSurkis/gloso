import { createServer } from 'node:http';
import type { Express } from 'express';

export function createHttpServer(app: Express) {
  const server = createServer({ maxHeaderSize: 16 * 1024 }, app);
  server.headersTimeout = 10_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 5_000;
  server.on('clientError', (_error, socket) => {
    if (!socket.writable) return;
    // Even malformed HTTP must not reach default error/stack logging.
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n');
  });
  return server;
}
