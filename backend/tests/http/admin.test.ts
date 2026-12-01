import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { createHttpServer } from '../../src/http/server.js';
import type { AdminActions } from '../../src/http/admin-routes.js';
import { TenantAdminError } from '../../src/modules/tenants/domain/tenant.js';
import { testConfig } from '../helpers/config.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }));
});
async function listen(ready = true) {
  const config = testConfig(); const report = vi.fn();
  const actions = { create: vi.fn<AdminActions['create']>(async () => ({ status: 'CREATED', tenantId: randomUUID() })),
    read: vi.fn<AdminActions['read']>(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    activate: vi.fn<AdminActions['activate']>(async () => { throw new TenantAdminError('CONFIGURATION_INCOMPLETE'); }),
    setPaused: vi.fn<AdminActions['setPaused']>(async (id) => ({ tenantId: String(id), configVersion: '1', paused: true })),
    patch: vi.fn<AdminActions['patch']>(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    replaceServices: vi.fn<AdminActions['replaceServices']>(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    replaceSchedule: vi.fn<AdminActions['replaceSchedule']>(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    operations: vi.fn<AdminActions['operations']>(async () => ({ items: [], next_cursor: null })),
    audits: vi.fn<AdminActions['audits']>(async () => ({ items: [], next_cursor: null })),
    status: vi.fn<AdminActions['status']>(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    recoveryCheck: vi.fn<AdminActions['recoveryCheck']>(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    recoveryResolve: vi.fn<AdminActions['recoveryResolve']>(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }) };
  const server = createHttpServer(createApp({ config, isReady: () => ready, reportInternalError: report, admin: actions }));
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (address === null || typeof address === 'string') throw new Error('TEST_ADDRESS');
  const url = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${config.adminTokens[0]}`, 'Content-Type': 'application/json' };
  return { actions, report, url, headers, config };
}

describe('opt-in Admin transport boundary and safety budgets', () => {
  it('requires auth and readiness before reading/parsing/mutating input', async () => {
    const d = await listen(false);
    expect((await fetch(`${d.url}/admin/tenants`, { method: 'POST', body: 'PII_SENTINEL' })).status).toBe(401);
    expect((await fetch(`${d.url}/admin/tenants`, { method: 'POST', headers: d.headers, body: '{}' })).status).toBe(503);
    expect(d.actions.create).not.toHaveBeenCalled();
  });
  it('returns allowlisted create/replay/pause DTOs without implicit HEAD/PATCH/DELETE routes', async () => {
    const d = await listen(); const id = randomUUID();
    d.actions.create.mockResolvedValueOnce({ status: 'CREATED', tenantId: id }).mockResolvedValueOnce({ status: 'CREATE_REPLAY', tenantId: id });
    const send = () => fetch(`${d.url}/admin/tenants`, { method: 'POST', headers: { ...d.headers, 'Idempotency-Key': 'fixture' }, body: '{}' });
    const created = await send(); expect(created.status).toBe(201); expect(await created.json()).toEqual({ status: 'CREATED', tenant_id: id });
    const replay = await send(); expect(replay.status).toBe(200); expect(await replay.json()).toEqual({ status: 'CREATE_REPLAY', tenant_id: id });
    expect(d.actions.create).toHaveBeenCalledWith('fixture', {});
    const paused = await fetch(`${d.url}/admin/tenants/${id}/admission`, { method: 'PUT', headers: d.headers, body: '{}' });
    expect(await paused.json()).toEqual({ tenant_id: id, config_version: '1', paused: true });
    for (const method of ['HEAD', 'POST', 'DELETE']) {
      const response = await fetch(`${d.url}/admin/tenants/${id}`, { method, headers: d.headers });
      expect(response.status).toBe(405); expect(response.headers.get('allow')).toBe('GET, PATCH');
    }
    expect(d.actions.read).not.toHaveBeenCalled();
    expect(created.headers.get('cache-control')).toBe('no-store'); expect(created.headers.has('etag')).toBe(false);
    expect(created.headers.has('x-powered-by')).toBe(false); expect(created.headers.has('access-control-allow-origin')).toBe(false);
  });
  it.each(['{"x":1,"x":2}', '{"x":{"a":1,"\\u0061":2}}', '{"x":"\\ud800"}', 'null', '[]', 'PII_SENTINEL'])('rejects malformed JSON before application %#', async (body) => {
    const d = await listen();
    const response = await fetch(`${d.url}/admin/tenants`, { method: 'POST', headers: d.headers, body });
    expect(response.status).toBe(400); expect(await response.text()).not.toContain('PII_SENTINEL');
    expect(d.actions.create).not.toHaveBeenCalled(); expect(d.report).not.toHaveBeenCalled();
  });
  it.each(['text/plain', 'application/json; charset=utf-16', 'application/json; charset=utf-8; foo=bar'])('rejects unsupported MIME %s', async (mime) => {
    const d = await listen(); const response = await fetch(`${d.url}/admin/tenants`, { method: 'POST', headers: { ...d.headers, 'Content-Type': mime }, body: '{}' });
    expect(response.status).toBe(415); expect(d.actions.create).not.toHaveBeenCalled();
  });
  it('rejects content encoding, unexpected query, URI errors and declared oversize bodies without echoes', async () => {
    const d = await listen();
    expect((await fetch(`${d.url}/admin/tenants`, { method: 'POST', headers: { ...d.headers, 'Content-Encoding': 'gzip' }, body: '{}' })).status).toBe(415);
    const query = await fetch(`${d.url}/admin/tenants?PII_SENTINEL=1`, { method: 'POST', headers: d.headers, body: '{}' });
    expect(query.status).toBe(400); expect(await query.text()).not.toContain('PII_SENTINEL');
    expect((await fetch(`${d.url}/admin/tenants/%zz`, { headers: d.headers })).status).toBe(400);
    expect((await fetch(`${d.url}/admin/tenants`, { method: 'POST', headers: d.headers, body: 'x'.repeat(512 * 1024 + 1) })).status).toBe(413);
    expect(d.actions.create).not.toHaveBeenCalled(); expect(d.report).not.toHaveBeenCalled();
  });
  it('enforces 2KiB chunked body limit, prohibits GET body and duplicate create headers', async () => {
    const d = await listen(); const id = randomUUID();
    const send = (path: string, method: string, headers: string[], body: string) => new Promise<number | undefined>((done, reject) => {
      const request = httpRequest(`${d.url}${path}`, { method, headers: ['Host', new URL(d.url).host,
        'Authorization', d.headers.Authorization, 'Content-Type', 'application/json', ...headers] }, (response) => { response.resume(); response.once('end', () => done(response.statusCode)); });
      request.once('error', reject); request.write(body.slice(0, 1)); request.end(body.slice(1));
    });
    expect(await send(`/admin/tenants/${id}/pilot/activate`, 'POST', ['Transfer-Encoding', 'chunked'], 'x'.repeat(2049))).toBe(413);
    expect(await send(`/admin/tenants/${id}`, 'GET', ['Content-Length', '2'], '{}')).toBe(400);
    expect(await send('/admin/tenants', 'POST', ['Idempotency-Key', 'one', 'Idempotency-Key', 'two'], '{}')).toBe(400);
    expect(d.actions.activate).not.toHaveBeenCalled(); expect(d.actions.read).not.toHaveBeenCalled(); expect(d.actions.create).not.toHaveBeenCalled();
  });
  it('maps domain errors safely and refuses malformed output without exposing SQL/PII', async () => {
    const d = await listen(); const id = randomUUID();
    d.actions.setPaused.mockRejectedValueOnce(new TenantAdminError('CONFIG_VERSION_CONFLICT', '7'));
    const conflict = await fetch(`${d.url}/admin/tenants/${id}/admission`, { method: 'PUT', headers: d.headers, body: '{}' });
    expect(conflict.status).toBe(409); expect(await conflict.json()).toEqual({ code: 'CONFIG_VERSION_CONFLICT', config_version: '7' });
    d.actions.read.mockResolvedValueOnce({ tenant_id: id, password: 'PII_SENTINEL' });
    const invalid = await fetch(`${d.url}/admin/tenants/${id}`, { headers: d.headers });
    expect(invalid.status).toBe(503); expect(await invalid.text()).not.toContain('PII_SENTINEL');
    d.actions.create.mockRejectedValueOnce(new Error('PII_SENTINEL raw SQL'));
    const failed = await fetch(`${d.url}/admin/tenants`, { method: 'POST', headers: d.headers, body: '{}' });
    expect(failed.status).toBe(500); expect(await failed.json()).toEqual({ code: 'INTERNAL_ERROR' }); expect(d.report).toHaveBeenCalledExactlyOnceWith();
  });
  it('allows query only on list routes and rejects forbidden output fields/invalid cursors without partial pages', async () => {
    const d = await listen(); const id = randomUUID();
    const response = await fetch(`${d.url}/admin/tenants/${id}/audits?limit=2&cursor=current.A.B`, { headers: d.headers });
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ items: [], next_cursor: null });
    expect(d.actions.audits).toHaveBeenCalledExactlyOnceWith(id, { limit: '2', cursor: 'current.A.B' });
    for (const suffix of ['?limit=2&limit=2', '?cursor=x&cursor=y', '?PII_SENTINEL=x', '?limit=%zz']) {
      const bad = await fetch(`${d.url}/admin/tenants/${id}/operations${suffix}`, { headers: d.headers });
      expect(bad.status).toBe(400); expect(await bad.text()).not.toContain('PII_SENTINEL');
    }
    expect(d.actions.operations).not.toHaveBeenCalled();
    const wrongMethod = await fetch(`${d.url}/admin/tenants/${id}/audits`, { method: 'POST', headers: d.headers, body: '{}' });
    expect(wrongMethod.status).toBe(405); expect(wrongMethod.headers.get('allow')).toBe('GET');
    d.actions.operations.mockResolvedValueOnce({ items: [], next_cursor: null, provider_ref: 'PII_SENTINEL' });
    const invalid = await fetch(`${d.url}/admin/tenants/${id}/operations`, { headers: d.headers });
    expect(invalid.status).toBe(503); expect(await invalid.json()).toEqual({ code: 'DEPENDENCY_UNAVAILABLE' });
    d.actions.audits.mockRejectedValueOnce(new TenantAdminError('INVALID_CURSOR'));
    const cursor = await fetch(`${d.url}/admin/tenants/${id}/audits?cursor=current.A.B`, { headers: d.headers });
    expect(cursor.status).toBe(400); expect(await cursor.json()).toEqual({ code: 'INVALID_CURSOR' });
  });
  it('rate limits the administrative identity and socket IP, ignoring spoofed forwarded headers', async () => {
    const d = await listen();
    for (let i = 0; i < 60; i += 1) expect((await fetch(`${d.url}/admin/unknown`, { headers: d.headers })).status).toBe(404);
    const limited = await fetch(`${d.url}/admin/unknown`, { headers: d.headers });
    expect(limited.status).toBe(429); expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 30; i += 1) expect((await fetch(`${d.url}/admin/unknown`, { headers: { 'X-Forwarded-For': `192.0.2.${i}` } })).status).toBe(401);
    expect((await fetch(`${d.url}/admin/unknown`, { headers: { 'X-Forwarded-For': '192.0.2.200' } })).status).toBe(429);
  });
  it('ends a stalled body after the 5s read budget without calling the use case', async () => {
    const d = await listen();
    const status = await new Promise<number | undefined>((done, reject) => {
      const request = httpRequest(`${d.url}/admin/tenants`, { method: 'POST', headers: { ...d.headers, 'Content-Length': '10' } }, (response) => {
        response.resume(); response.once('end', () => done(response.statusCode));
      });
      request.once('error', reject); request.write('{');
    });
    expect(status).toBe(503); expect(d.actions.create).not.toHaveBeenCalled();
  }, 10_000);
});
