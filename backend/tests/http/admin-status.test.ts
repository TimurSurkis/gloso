import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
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

const tenantId = randomUUID();
const validStatus = { tenant_id: tenantId, lifecycle: 'CONFIGURED', config_version: '7', configuration_complete: true,
  pilot: { activated_at: '2026-11-30T09:00:00.000Z', ends_at: '2026-12-14T09:00:00.000Z', minutes_limit: 40, used_minutes: '3', usage_unresolved: false },
  admission: { allowed: false, blockers: ['ADMIN_PAUSED'] }, call_gate: { state: 'IDLE', owner_version: '0' },
  booking_gate: { state: 'IDLE', owner_version: '1', operation_id: null } };

async function listen(ready = true) {
  const config = testConfig(); const report = vi.fn();
  const actions: AdminActions = { create: vi.fn(), read: vi.fn(), activate: vi.fn(), setPaused: vi.fn(), patch: vi.fn(),
    replaceServices: vi.fn(), replaceSchedule: vi.fn(), operations: vi.fn(), audits: vi.fn(),
    status: vi.fn<AdminActions['status']>(async () => validStatus), recoveryCheck: vi.fn(), recoveryResolve: vi.fn() };
  const server = createHttpServer(createApp({ config, isReady: () => ready, reportInternalError: report, admin: actions }));
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (address === null || typeof address === 'string') throw new Error('TEST_ADDRESS');
  const url = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${config.adminTokens[0]}`, 'Content-Type': 'application/json' };
  return { actions, report, url, headers };
}

describe('GET /admin/tenants/:id/status transport', () => {
  it('route contract: GET, empty body/query, admin bearer, no-store', async () => {
    const d = await listen();
    const response = await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { headers: { Authorization: d.headers.Authorization } });
    expect(response.status).toBe(200); expect(await response.json()).toEqual(validStatus);
    expect(response.headers.get('cache-control')).toBe('no-store'); expect(response.headers.has('etag')).toBe(false);
    expect(d.actions.status).toHaveBeenCalledExactlyOnceWith(tenantId);
    // unauthenticated
    expect((await fetch(`${d.url}/admin/tenants/${tenantId}/status`)).status).toBe(401);
  });

  it('empty query enforced; no list params; GET body rejected', async () => {
    const d = await listen();
    for (const suffix of ['?x=1', '?limit=2', '?cursor=a.b.c', '?x=1&x=2']) {
      const bad = await fetch(`${d.url}/admin/tenants/${tenantId}/status${suffix}`, { headers: d.headers });
      expect(bad.status).toBe(400); expect(await bad.text()).not.toContain('x=1');
    }
    expect(d.actions.status).not.toHaveBeenCalled();
  });

  it('method not allowed; other methods 405 Allow GET; not matched for subpaths', async () => {
    const d = await listen();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      const response = await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { method, headers: d.headers, ...(method === 'POST' ? { body: '{}' } : {}) });
      expect(response.status).toBe(405); expect(response.headers.get('allow')).toBe('GET');
    }
    expect((await fetch(`${d.url}/admin/tenants/${tenantId}/status/extra`, { headers: d.headers })).status).toBe(404);
    expect(d.actions.status).not.toHaveBeenCalled();
  });

  it('readiness gate 503', async () => {
    const d = await listen(false);
    expect((await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { headers: d.headers })).status).toBe(503);
    expect(d.actions.status).not.toHaveBeenCalled();
  });

  it('maps invalid id / not found / dependency / unknown errors safely; malformed output 503 without echo', async () => {
    const d = await listen();
    vi.mocked(d.actions.status).mockRejectedValueOnce(new TenantAdminError('INVALID_REQUEST'));
    expect((await fetch(`${d.url}/admin/tenants/not-a-uuid/status`, { headers: d.headers })).status).toBe(400);
    expect(d.actions.status).toHaveBeenCalledWith('not-a-uuid');
    vi.mocked(d.actions.status).mockRejectedValueOnce(new TenantAdminError('TENANT_NOT_FOUND'));
    const nf = await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { headers: d.headers });
    expect(nf.status).toBe(404); expect(await nf.json()).toEqual({ code: 'TENANT_NOT_FOUND' });
    vi.mocked(d.actions.status).mockRejectedValueOnce(new TenantAdminError('DEPENDENCY_UNAVAILABLE'));
    expect((await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { headers: d.headers })).status).toBe(503);
    vi.mocked(d.actions.status).mockRejectedValueOnce(new Error('PII_SENTINEL raw SQL'));
    const err = await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { headers: d.headers });
    expect(err.status).toBe(500); expect(await err.text()).not.toContain('PII_SENTINEL');
    // malformed output (extra field / hidden blocker) => 503, no partial data
    vi.mocked(d.actions.status).mockResolvedValueOnce({ ...validStatus, provider_ref: 'PII_SENTINEL', call_id: randomUUID() });
    const malformed = await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { headers: d.headers });
    expect(malformed.status).toBe(503); expect(await malformed.text()).not.toContain('PII_SENTINEL');
    vi.mocked(d.actions.status).mockResolvedValueOnce({ ...validStatus, admission: { allowed: true, blockers: ['ADMIN_PAUSED'] } });
    expect((await fetch(`${d.url}/admin/tenants/${tenantId}/status`, { headers: d.headers })).status).toBe(503);
  });
});
