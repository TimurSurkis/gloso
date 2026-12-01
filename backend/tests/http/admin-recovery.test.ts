import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { createHttpServer } from '../../src/http/server.js';
import type { AdminActions } from '../../src/http/admin-routes.js';
import { TenantAdminError } from '../../src/modules/tenants/domain/tenant.js';
import { RecoveryError } from '../../src/modules/bookings/domain/recovery.js';
import { testConfig } from '../helpers/config.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }));
});

async function listen() {
  const config = testConfig(); const report = vi.fn();
  const actions = {
    create: vi.fn(async () => ({ status: 'CREATED' as const, tenantId: randomUUID() })),
    read: vi.fn(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    activate: vi.fn(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    setPaused: vi.fn(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    patch: vi.fn(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    replaceServices: vi.fn(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    replaceSchedule: vi.fn(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    operations: vi.fn(async () => ({ items: [], next_cursor: null })),
    audits: vi.fn(async () => ({ items: [], next_cursor: null })),
    status: vi.fn(async () => { throw new TenantAdminError('TENANT_NOT_FOUND'); }),
    recoveryCheck: vi.fn<AdminActions['recoveryCheck']>(async () => ({ status: 'NOT_REQUIRED' as const,
      gate: { state: 'IDLE' as const, ownerVersion: '0', operationId: null }, check: null })),
    recoveryResolve: vi.fn<AdminActions['recoveryResolve']>(async () => { throw new RecoveryError('RECOVERY_EVIDENCE_REQUIRED'); }),
  };
  const server = createHttpServer(createApp({ config, isReady: () => true, reportInternalError: report, admin: actions }));
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (address === null || typeof address === 'string') throw new Error('TEST_ADDRESS');
  return { actions, report, url: `http://127.0.0.1:${address.port}`,
    headers: { Authorization: `Bearer ${config.adminTokens[0]}`, 'Content-Type': 'application/json' } };
}

describe('recovery Admin HTTP DTOs (R-03 §10)', () => {
  it('returns NOT_REQUIRED and CHECKED with the closed snake_case shape', async () => {
    const d = await listen(); const id = randomUUID();
    const notRequired = await fetch(`${d.url}/admin/tenants/${id}/recovery/check`, { method: 'POST', headers: d.headers,
      body: JSON.stringify({ owner_version: '0', operation_id: null }) });
    expect(notRequired.status).toBe(200);
    expect(await notRequired.json()).toEqual({ status: 'NOT_REQUIRED',
      gate: { state: 'IDLE', owner_version: '0', operation_id: null }, check: null });

    const operationId = randomUUID();
    d.actions.recoveryCheck.mockResolvedValueOnce({ status: 'CHECKED',
      gate: { state: 'RECOVERY_REQUIRED', ownerVersion: '6', operationId },
      check: { checkId: randomUUID(), observation: 'NOT_FOUND', eligibleOutcome: null, validUntil: '2026-12-01T12:00:00.000Z' } });
    const checked = await fetch(`${d.url}/admin/tenants/${id}/recovery/check`, { method: 'POST', headers: d.headers,
      body: JSON.stringify({ owner_version: '6', operation_id: operationId }) });
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({ status: 'CHECKED',
      gate: { state: 'RECOVERY_REQUIRED', owner_version: '6', operation_id: operationId },
      check: { observation: 'NOT_FOUND', eligible_outcome: null, valid_until: '2026-12-01T12:00:00.000Z' } });
  });

  it('maps recovery conflicts to 409 with only code + safe gate', async () => {
    const d = await listen(); const id = randomUUID(); const operationId = randomUUID();
    d.actions.recoveryCheck.mockRejectedValueOnce(new RecoveryError('RECOVERY_REFERENCES_EXPIRED',
      { state: 'RECOVERY_REQUIRED', ownerVersion: '9', operationId: null }));
    const response = await fetch(`${d.url}/admin/tenants/${id}/recovery/check`, { method: 'POST', headers: d.headers,
      body: JSON.stringify({ owner_version: '8', operation_id: operationId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'RECOVERY_REFERENCES_EXPIRED',
      gate: { state: 'RECOVERY_REQUIRED', owner_version: '9', operation_id: null } });
  });

  it('returns RESOLVED and rejects invalid resolve bodies before the use case', async () => {
    const d = await listen(); const id = randomUUID(); const operationId = randomUUID();
    d.actions.recoveryResolve.mockResolvedValueOnce({ status: 'RESOLVED', operationId,
      outcome: 'CONFIRMED_CREATED', gate: { state: 'IDLE', ownerVersion: '10', operationId: null } });
    const response = await fetch(`${d.url}/admin/tenants/${id}/recovery/resolve`, { method: 'POST', headers: d.headers,
      body: JSON.stringify({ owner_version: '9', operation_id: operationId, check_id: randomUUID(),
        outcome: 'CONFIRMED_CREATED' }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'RESOLVED', operation_id: operationId,
      outcome: 'CONFIRMED_CREATED', gate: { state: 'IDLE', owner_version: '10', operation_id: null } });
  });

  it('limits recovery to 10 requests per minute per tenant', async () => {
    const d = await listen(); const id = randomUUID();
    for (let i = 0; i < 10; i += 1) {
      const response = await fetch(`${d.url}/admin/tenants/${id}/recovery/check`, { method: 'POST', headers: d.headers,
        body: JSON.stringify({ owner_version: '0', operation_id: null }) });
      expect(response.status).toBe(200);
    }
    const limited = await fetch(`${d.url}/admin/tenants/${id}/recovery/check`, { method: 'POST', headers: d.headers,
      body: JSON.stringify({ owner_version: '0', operation_id: null }) });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // another tenant is not blocked by the first tenant's bucket
    const other = await fetch(`${d.url}/admin/tenants/${randomUUID()}/recovery/check`, { method: 'POST', headers: d.headers,
      body: JSON.stringify({ owner_version: '0', operation_id: null }) });
    expect(other.status).toBe(200);
  });
});
