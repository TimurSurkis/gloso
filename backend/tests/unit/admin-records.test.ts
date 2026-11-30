import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { HmacAdminCursor } from '../../src/infrastructure/admin-cursor.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { ReadAdminRecords, operationSchema, auditProjectionSchema } from '../../src/shared/application/admin-records.js';
import type { AdminRecordsRepository } from '../../src/shared/application/admin-records.js';
import { readAdminListQuery } from '../../src/http/admin-transport.js';
import type { IncomingMessage } from 'node:http';
import { keyringConfig } from '../helpers/keyring.js';

const now = new Date('2026-11-30T12:00:00Z');
const scope = () => ({ resource: 'audits' as const, tenantId: randomUUID(), limit: 2 });
describe('scoped canonical HMAC Admin cursors', () => {
  it('bounds expiry by last row and 15 minutes, with independent cursor keys', () => {
    const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig())); const cursor = new HmacAdminCursor(keys); const s = scope(); const id = randomUUID();
    const token = cursor.issue(s, id, now, new Date(now.getTime() + 120_999));
    expect(cursor.verify(token, s, now)).toBe(id);
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    expect(payload.expires_at - payload.issued_at).toBe(120);
    expect(() => cursor.verify(token, s, new Date(now.getTime() + 120_000))).toThrow('INVALID_CURSOR');
    const long = cursor.issue(s, id, now, new Date(now.getTime() + 3_600_000));
    expect(JSON.parse(Buffer.from(long.split('.')[1]!, 'base64url').toString()).expires_at - payload.issued_at).toBe(900);
    expect(() => cursor.issue(s, id, now, now)).toThrow('DEPENDENCY_UNAVAILABLE');
  });
  it('rejects scope/limit/resource substitution, future issue, wrong keys, oversized and alternate base64 wire', () => {
    const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig())); const cursor = new HmacAdminCursor(keys); const s = scope();
    const token = cursor.issue(s, randomUUID(), now, new Date(now.getTime() + 300_000));
    for (const changed of [{ ...s, tenantId: randomUUID() }, { ...s, limit: 1 }, { ...s, resource: 'operations' as const }]) {
      expect(() => cursor.verify(token, changed, now)).toThrow('INVALID_CURSOR');
    }
    expect(() => cursor.verify(token, s, new Date(now.getTime() - 1000))).toThrow('INVALID_CURSOR');
    const wrong = new HmacAdminCursor(KeyringSnapshot.parse(JSON.stringify(keyringConfig())));
    expect(() => wrong.verify(token, s, now)).toThrow('INVALID_CURSOR');
    for (const value of [token + '=', token + '.extra', 'x'.repeat(2049), token.replace(/^current/, 'unknown'), token.slice(0, -1)]) {
      expect(() => cursor.verify(value, s, now)).toThrow('INVALID_CURSOR');
    }
  });
  it('rejects signed noncanonical/duplicate/extra keys and excessive TTL; accepts old key on rotation', () => {
    const config = keyringConfig(); const keys = KeyringSnapshot.parse(JSON.stringify(config)); const s = scope(); const old = new HmacAdminCursor(keys);
    const token = old.issue(s, randomUUID(), now, new Date(now.getTime() + 300_000));
    const json = Buffer.from(token.split('.')[1]!, 'base64url').toString();
    const sign = (raw: string, family = 'gloso:cursor:v1') => {
      const encoded = Buffer.from(raw).toString('base64url');
      return `current.${encoded}.${createHmac('sha256', keys.key('cursor', 'current')).update(`${family}:current.${encoded}`).digest('base64url')}`;
    };
    for (const raw of [' ' + json, json.replace('{', '{"version":1,'), json.replace('{', '{"PII_SENTINEL":1,'), JSON.stringify({ ...JSON.parse(json), expires_at: Math.floor(now.getTime() / 1000) + 901 })]) {
      expect(() => old.verify(sign(raw), s, now)).toThrow('INVALID_CURSOR');
    }
    expect(() => old.verify(sign(json, 'gloso:slot:v1'), s, now)).toThrow('INVALID_CURSOR');
    config.cursor.keys.push({ id: 'next', secret_hex: randomBytes(32).toString('hex') }); config.cursor.write_key_id = 'next';
    expect(new HmacAdminCursor(KeyringSnapshot.parse(JSON.stringify(config))).verify(token, s, now)).toBe(JSON.parse(json).last_id);
  });
});

describe('Admin list input and safe output', () => {
  it('uses default limit and rejects coercion/invalid cursor before persistence', async () => {
    const operations = vi.fn<AdminRecordsRepository['operations']>(async () => ({ items: [], next_cursor: null }));
    const read = new ReadAdminRecords({ operations, audits: async () => ({ items: [], next_cursor: null }) }); const id = randomUUID();
    await read.execute('operations', id, {}); expect(operations).toHaveBeenCalledExactlyOnceWith(id, { limit: 50, cursor: null });
    for (const query of [{ limit: 5 }, { limit: '01' }, { limit: '0' }, { limit: '101' }, { PII_SENTINEL: 'x' }]) {
      await expect(read.execute('operations', id, query)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    await expect(read.execute('operations', id, { cursor: 'PII_SENTINEL' })).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    expect(operations).toHaveBeenCalledTimes(1);
  });
  it.each(['limit=1&limit=2', 'cursor=x&cursor=y', 'PII_SENTINEL=1', 'limit[]=1', '%zz=1', 'cursor=%ED%A0%80', 'cursor=' + 'x'.repeat(4096)])('rejects raw duplicate/unknown/malformed query %s', (query) => {
    expect(() => readAdminListQuery({ url: '/tenants/fixture/audits?' + query } as IncomingMessage)).toThrow('INVALID_REQUEST');
  });
  it('decodes query names once and rejects impossible result combinations or forbidden projection columns', () => {
    expect(readAdminListQuery({ url: '/x?%6cimit=2&cursor=current.A.B' } as IncomingMessage)).toEqual({ limit: '2', cursor: 'current.A.B' });
    const op = { operation_id: randomUUID(), kind: 'BOOKING', status: 'COMPLETED', result_code: 'BOOKED', parent_operation_id: null, expires_at: now.toISOString() };
    expect(operationSchema.safeParse(op).success).toBe(true);
    for (const changed of [{ ...op, status: 'UNCERTAIN' }, { ...op, kind: 'RELAY_SMS' }, { ...op, parent_operation_id: randomUUID() }, { ...op, call_id: randomUUID() }]) {
      expect(operationSchema.safeParse(changed).success).toBe(false);
    }
    const audit = { audit_id: randomUUID(), hour_start: '2026-11-30T12:00:00Z', expires_at: '2026-12-30T12:00:00Z', charged_minutes: null, outcome: null };
    expect(auditProjectionSchema.safeParse(audit).success).toBe(true);
    expect(auditProjectionSchema.safeParse({ ...audit, created_at: now.toISOString() }).success).toBe(false);
    expect(auditProjectionSchema.safeParse({ ...audit, charged_minutes: 1.5 }).success).toBe(false);
  });
});
