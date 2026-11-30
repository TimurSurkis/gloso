import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { PgAdminRecordsRepository } from '../../src/infrastructure/database/admin-records-repository.js';
import { HmacAdminCursor } from '../../src/infrastructure/admin-cursor.js';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { withTenantAdminFixture, partialTenant } from '../helpers/tenant-admin-fixtures.js';
import { keyringConfig, testPermit } from '../helpers/keyring.js';
import { registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { adminHttpProcess } from '../helpers/admin-http-process.js';

async function audit(client: Client, codec: AesGcmAuditCodec, tenantId: string, expired = false, chargedMinutes: number | null = null) {
  const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0]!.now as Date;
  const hourStart = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 - (expired ? 721 : 0) * 3_600_000);
  const expiresAt = new Date(hourStart.getTime() + 720 * 3_600_000);
  const row = codec.encrypt({ auditId: randomUUID(), tenantId, hourStart, expiresAt, revision: 0n },
    { chargedMinutes, outcome: null }, testPermit(), expired ? hourStart : now);
  await client.query(`INSERT INTO audit_logs (audit_id,tenant_id,hour_start,expires_at,format_version,key_id,revision,nonce,ciphertext,auth_tag)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [row.auditId, tenantId, hourStart, expiresAt, 1, row.keyId, '0', row.nonce, row.ciphertext, row.authTag]);
  return row;
}
async function operation(client: Client, tenantId: string, expirySeconds = 3600) {
  const callId = randomUUID(); const id = randomUUID();
  await client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS time)
    INSERT INTO call_sessions (call_id,tenant_id,provider_profile_ref,admission_key,idempotency_key_id,ai_state,usage_state,first_seen_at,expires_at)
    SELECT $1,$2,'fixture',$3,'current','ENDED','PENDING',time-interval '1 day',time+$4*interval '1 second' FROM instant`, [callId, tenantId, randomBytes(32), expirySeconds]);
  await client.query(`INSERT INTO operations (operation_id,tenant_id,call_id,kind,operation_key,status,provider_profile_ref,first_seen_at,expires_at)
    SELECT $1,tenant_id,call_id,'RELAY_SMS',$2,'FAILED','fixture',first_seen_at,expires_at FROM call_sessions WHERE call_id=$3`, [id, randomBytes(32), callId]);
  return id;
}

describe('scoped live-only Admin pages on private PostgreSQL', () => {
  it('pages operations by UUID, excludes expired/foreign rows and continues after deletion of cursor row', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant); const other = await d.create.execute(await d.key(), partialTenant);
      const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig()));
      const repo = new PgAdminRecordsRepository(d.pool, new AesGcmAuditCodec(keys), new HmacAdminCursor(keys));
      const ids = [];
      for (let n = 0; n < 4; n += 1) ids.push(await operation(d.client, tenant.tenantId)); ids.sort();
      await operation(d.client, tenant.tenantId, -1); await operation(d.client, other.tenantId);
      const first = await repo.operations(tenant.tenantId, { limit: 2, cursor: null });
      expect(first.items.map((value) => value.operation_id)).toEqual(ids.slice(0, 2)); expect(first.next_cursor).not.toBeNull();
      expect(Object.keys(first.items[0]!).sort()).toEqual(['expires_at', 'kind', 'operation_id', 'parent_operation_id', 'result_code', 'status']);
      await d.client.query('DELETE FROM operations WHERE operation_id=$1', [ids[1]]);
      const second = await repo.operations(tenant.tenantId, { limit: 2, cursor: first.next_cursor });
      expect(second.items.map((value) => value.operation_id)).toEqual(ids.slice(2)); expect(second.next_cursor).toBeNull();
      await expect(repo.operations(other.tenantId, { limit: 2, cursor: first.next_cursor })).rejects.toThrow('INVALID_CURSOR');
      await expect(repo.operations(tenant.tenantId, { limit: 1, cursor: first.next_cursor })).rejects.toThrow('INVALID_CURSOR');
      await expect(repo.audits(tenant.tenantId, { limit: 2, cursor: first.next_cursor })).rejects.toThrow('INVALID_CURSOR');
    });
  });
  it('authenticates a full audit page, preserves null versus zero, and never decrypts expired rows', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant); const other = await d.create.execute(await d.key(), partialTenant);
      const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig())); const codec = new AesGcmAuditCodec(keys);
      const rows = [await audit(d.client, codec, tenant.tenantId), await audit(d.client, codec, tenant.tenantId, false, 0), await audit(d.client, codec, tenant.tenantId, false, 2)];
      const expired = await audit(d.client, codec, tenant.tenantId, true); await audit(d.client, codec, other.tenantId);
      await d.client.query("UPDATE audit_logs SET auth_tag=decode(repeat('00',16),'hex') WHERE audit_id=$1", [expired.auditId]);
      const decrypt = vi.spyOn(codec, 'decrypt');
      const repo = new PgAdminRecordsRepository(d.pool, codec, new HmacAdminCursor(keys));
      const first = await repo.audits(tenant.tenantId, { limit: 2, cursor: null });
      const second = await repo.audits(tenant.tenantId, { limit: 2, cursor: first.next_cursor });
      const items = [...first.items, ...second.items];
      expect(items.map((value) => value.audit_id)).toEqual(rows.map((value) => value.auditId).sort());
      expect(items.map((value) => value.charged_minutes)).toEqual(rows.sort((a, b) => a.auditId < b.auditId ? -1 : 1).map((row) => codec.decrypt(row, new Date()).chargedMinutes));
      expect(items.every((value) => value.outcome === null && /:00:00Z$/.test(value.hour_start))).toBe(true);
      expect(decrypt.mock.calls.some(([row]) => row.auditId === expired.auditId)).toBe(false);
      expect(Object.keys(items[0]!).sort()).toEqual(['audit_id', 'charged_minutes', 'expires_at', 'hour_start', 'outcome']);
      const before = (await d.client.query('SELECT * FROM audit_logs ORDER BY audit_id')).rows;
      await repo.audits(tenant.tenantId, { limit: 50, cursor: null });
      expect((await d.client.query('SELECT * FROM audit_logs ORDER BY audit_id')).rows).toEqual(before);
    });
  });
  it('fails the entire page on one corrupt live row or missing decryption key, without silent empty/partial results', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant);
      const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig())); const codec = new AesGcmAuditCodec(keys);
      await audit(d.client, codec, tenant.tenantId); const bad = await audit(d.client, codec, tenant.tenantId);
      await d.client.query("UPDATE audit_logs SET auth_tag=decode(repeat('00',16),'hex') WHERE audit_id=$1", [bad.auditId]);
      await expect(new PgAdminRecordsRepository(d.pool, codec, new HmacAdminCursor(keys)).audits(tenant.tenantId, { limit: 50, cursor: null })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
      const wrong = new AesGcmAuditCodec(KeyringSnapshot.parse(JSON.stringify(keyringConfig())));
      await expect(new PgAdminRecordsRepository(d.pool, wrong, new HmacAdminCursor(keys)).audits(tenant.tenantId, { limit: 50, cursor: null })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
    });
  });
  it('permits audit-only UUID anchors but not operations after config erasure/expiry, and never recreates rows', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant); const anchor = randomUUID();
      const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig())); const codec = new AesGcmAuditCodec(keys);
      await d.client.query('INSERT INTO tenants (id) VALUES ($1)', [anchor]); await audit(d.client, codec, anchor);
      const repo = new PgAdminRecordsRepository(d.pool, codec, new HmacAdminCursor(keys));
      expect((await repo.audits(anchor, { limit: 50, cursor: null })).items).toHaveLength(1);
      await expect(repo.operations(anchor, { limit: 50, cursor: null })).rejects.toThrow('TENANT_NOT_FOUND');
      await d.client.query(`WITH instant AS MATERIALIZED (SELECT clock_timestamp()-interval '16 days' AS time)
        UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=time,erase_after=time+interval '336 hours' FROM instant`);
      await expect(repo.operations(tenant.tenantId, { limit: 50, cursor: null })).rejects.toThrow('TENANT_NOT_FOUND');
      expect((await repo.audits(tenant.tenantId, { limit: 50, cursor: null })).items).toEqual([]);
      await expect(repo.audits(randomUUID(), { limit: 50, cursor: null })).rejects.toThrow('TENANT_NOT_FOUND');
      expect((await d.client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 2 }]);
    });
  });
  it('checks cursor age after waiting for tenant locks, not at transaction start', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant); const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig()));
      const cursor = new HmacAdminCursor(keys); const instant = (await d.client.query('SELECT clock_timestamp() AS now')).rows[0]!.now as Date;
      const token = cursor.issue({ resource: 'operations', tenantId: tenant.tenantId, limit: 2 }, randomUUID(), instant, new Date(instant.getTime() + 1600));
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN'); await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenant.tenantId]);
      const repo = new PgAdminRecordsRepository(d.pool, new AesGcmAuditCodec(keys), cursor);
      const pending = repo.operations(tenant.tenantId, { limit: 2, cursor: token }); const assertion = expect(pending).rejects.toThrow('INVALID_CURSOR');
      try { await delay(1650); } finally { await blocker.query('COMMIT'); }
      await assertion;
    });
  });
  it('checks operation expiry after waiting for locks even if cleanup has not run', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant); await operation(d.client, tenant.tenantId, 0.2);
      const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig())); const blocker = await d.fixture.connect();
      await blocker.query('BEGIN'); await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenant.tenantId]);
      const repo = new PgAdminRecordsRepository(d.pool, new AesGcmAuditCodec(keys), new HmacAdminCursor(keys));
      const pending = repo.operations(tenant.tenantId, { limit: 50, cursor: null });
      try { await delay(300); } finally { await blocker.query('COMMIT'); }
      expect((await pending).items).toEqual([]); expect((await d.client.query('SELECT count(*)::int AS n FROM operations')).rows[0]!.n).toBe(1);
    });
  });
  it('serves authenticated HTTP pages, rejects raw query errors and suppresses corrupted-audit partial responses', async () => {
    await withTenantAdminFixture(async (d) => {
      const tenant = await d.create.execute(await d.key(), partialTenant); const config = keyringConfig();
      const keys = KeyringSnapshot.parse(JSON.stringify(config)); const codec = new AesGcmAuditCodec(keys);
      const rows = [await audit(d.client, codec, tenant.tenantId), await audit(d.client, codec, tenant.tenantId)];
      await operation(d.client, tenant.tenantId); await registerAuditKey(d.client, 'current');
      const app = await adminHttpProcess(d.fixture, config);
      try {
        await app.ready(); const base = `${app.url}/admin/tenants/${tenant.tenantId}`;
        expect((await fetch(`${base}/audits`)).status).toBe(401);
        const response = await fetch(`${base}/audits?limit=1`, { headers: app.headers });
        expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store'); expect(response.headers.has('etag')).toBe(false);
        const first = await response.json() as { items: unknown[]; next_cursor: string };
        expect(first.items).toHaveLength(1); expect(first.next_cursor).toBeTypeOf('string');
        const next = await fetch(`${base}/audits?limit=1&cursor=${first.next_cursor}`, { headers: app.headers });
        expect(next.status).toBe(200); expect(await next.json()).toMatchObject({ next_cursor: null });
        const operations = await fetch(`${base}/operations`, { headers: app.headers }); expect(operations.status).toBe(200);
        for (const query of ['limit=01', 'limit=1&limit=2', 'PII_SENTINEL=x', 'cursor=PII_SENTINEL', 'cursor=%zz']) {
          const bad = await fetch(`${base}/audits?${query}`, { headers: app.headers }); expect(bad.status).toBe(400); expect(await bad.text()).not.toContain('PII_SENTINEL');
        }
        await d.client.query("UPDATE audit_logs SET auth_tag=decode(repeat('00',16),'hex') WHERE audit_id=$1", [rows[0]!.auditId]);
        const bad = await fetch(`${base}/audits`, { headers: app.headers }); expect(bad.status).toBe(503);
        expect(await bad.json()).toEqual({ code: 'DEPENDENCY_UNAVAILABLE' });
      } finally { expect(await app.stop()).toBe(0); app.assertSafeLogs(); }
    });
  });
});
