import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import { createConnection } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { createHttpServer } from '../../src/http/server.js';
import { testConfig } from '../helpers/config.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }));
});

async function listen(isReady = () => false) {
  const config = testConfig();
  const reportInternalError = vi.fn();
  const server = createHttpServer(createApp({ config, isReady, reportInternalError }));
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS');
  return { url: `http://127.0.0.1:${address.port}`, config, reportInternalError };
}

describe('implemented health transport only', () => {
  it('reports liveness, no-store and no technology/cache metadata', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/health/live`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ live: true });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.has('etag')).toBe(false);
    expect(response.headers.has('x-powered-by')).toBe(false);
    expect(response.headers.has('access-control-allow-origin')).toBe(false);
  });

  it('does not pretend readiness without DB/schema/retention cleanup', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ready: false });
  });

  it('does not issue conditional 304 responses for health', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/health/live`, { headers: { 'If-None-Match': '*', 'If-Modified-Since': 'Wed, 01 Jan 2031 00:00:00 GMT' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ live: true });
  });

  it('uses an injected real readiness probe and reflects shutdown/revocation', async () => {
    let ready = true;
    const { url } = await listen(() => ready);
    const response = await fetch(`${url}/health/ready`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ready: true });
    ready = false;
    expect((await fetch(`${url}/health/ready`)).status).toBe(503);
  });

  it.each(['POST', 'PUT', 'DELETE', 'HEAD'])('does not add health method %s implicitly', async (method) => {
    const { url } = await listen();
    const response = await fetch(`${url}/health/live`, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
  });

  it('rejects query keys without reflecting their name or contents', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/health/live?PII_SENTINEL=contact`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: 'INVALID_REQUEST', invalid_fields: [{ field: 'query', code: 'UNKNOWN_FIELDS' }] });
  });

  it('does not reflect an unknown URL or body in the 404 response', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/PII_SENTINEL?contact=PII_SENTINEL`, { method: 'POST', body: 'PII_SENTINEL payload' });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'NOT_FOUND' });
  });

  it('redacts raw probe errors and reports a fixed internal event only', async () => {
    const { url, reportInternalError } = await listen(() => { throw new Error('PII_SENTINEL secret SQL'); });
    const response = await fetch(`${url}/health/ready`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ code: 'INTERNAL_ERROR' });
    expect(reportInternalError).toHaveBeenCalledExactlyOnceWith();
  });

  it('guards the admin boundary but does not fake an implemented Admin API', async () => {
    const { url, config } = await listen();
    expect((await fetch(`${url}/admin/tenants`)).status).toBe(401);
    const response = await fetch(`${url}/admin/tenants`, { headers: { Authorization: `Bearer ${config.adminTokens[0]}` } });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'NOT_FOUND' });
  });

  it('does not treat a mock tool header as Admin authorization', async () => {
    const { url } = await listen();
    const response = await fetch(`${url}/admin/tenants`, { headers: { 'X-Test-Call-Id': 'fixture', 'X-Admin-Token': 'PII_SENTINEL' } });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'UNAUTHORIZED' });
  });

  it('rejects a GET body before returning health', async () => {
    const { url } = await listen();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${url}/health/live`, { method: 'GET', headers: { 'Content-Length': '12' } }, (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
      });
      request.once('error', reject);
      request.end('PII_SENTINEL');
    });
    expect(status).toBe(400);
  });

  it('blocks a forged production config before creating routes', () => {
    expect(() => createApp({ config: { ...testConfig(), environment: 'production' }, isReady: () => true, reportInternalError: vi.fn() })).toThrow('PRODUCTION_NOT_SUPPORTED');
  });

  it('rejects duplicate Authorization headers instead of trusting the first', async () => {
    const { url, config } = await listen();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${url}/admin/tenants`, {
        headers: ['Host', new URL(url).host, 'Authorization', `Bearer ${config.adminTokens[0]}`, 'Authorization', `Bearer ${config.adminTokens[0]}`],
      }, (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
      });
      request.once('error', reject);
      request.end();
    });
    expect(status).toBe(401);
  });

  it('does not reflect malformed HTTP or log a raw parser error', async () => {
    const { url, reportInternalError } = await listen();
    const address = new URL(url);
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: address.hostname, port: Number(address.port) });
      const parts: Buffer[] = [];
      socket.once('connect', () => socket.end('PII_SENTINEL malformed request\r\n\r\n'));
      socket.on('data', (part: Buffer) => parts.push(part));
      socket.once('error', reject);
      socket.once('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    });
    expect(raw).toContain('400 Bad Request');
    expect(raw).not.toContain('PII_SENTINEL');
    expect(reportInternalError).not.toHaveBeenCalled();
  });
});
