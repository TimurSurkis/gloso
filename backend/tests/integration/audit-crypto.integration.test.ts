import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it } from 'vitest';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { AuditBudgetStore, registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { verifyKeyConfiguration } from '../../src/infrastructure/database/verify-keys.js';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { auditLogs } from '../../src/infrastructure/database/schema.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';
import { auditFixture, keyringConfig } from '../helpers/keyring.js';

const execute = promisify(execFile);

describe('committed crypto reservations, rotation and startup key verification', () => {
  it('refuses unregistered keys/invalid reservations, never upserts, and registration never resets usage', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client);
      const pool = fixture.createPool();
      const store = new AuditBudgetStore(pool);
      await expect(store.reserve('current', 1)).rejects.toThrow(/^AUDIT_BUDGET_UNAVAILABLE$/);
      expect((await client.query('SELECT count(*)::int AS n FROM audit_key_budgets')).rows).toEqual([{ n: 0 }]);
      await registerAuditKey(client, 'current');
      for (const count of [0, -1, 257, 0.5, NaN]) await expect(store.reserve('current', count)).rejects.toThrow(/^AUDIT_BUDGET_UNAVAILABLE$/);
      const permit = await store.reserve('current', 2);
      permit.consume(); permit.consume();
      expect(() => permit.consume()).toThrow(/^AUDIT_BUDGET_UNAVAILABLE$/);
      await registerAuditKey(client, 'current');
      expect((await client.query('SELECT reserved_encryptions FROM audit_key_budgets')).rows).toEqual([{ reserved_encryptions: '2' }]);
      expect(JSON.stringify(permit)).not.toContain('remaining');
      pool.emit('error', new Error('PII_SENTINEL idle driver error'));
      await expect(store.reserve('current', 1)).rejects.toThrow(/^AUDIT_BUDGET_UNAVAILABLE$/);
      expect((await client.query('SELECT reserved_encryptions FROM audit_key_budgets')).rows).toEqual([{ reserved_encryptions: '2' }]);
    });
  });

  it('enforces the cap across independent connection pools and never returns unused reservations', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      await client.query('UPDATE audit_key_budgets SET reserved_encryptions=16777214');
      const a = new AuditBudgetStore(fixture.createPool()); const b = new AuditBudgetStore(fixture.createPool());
      const results = await Promise.allSettled([a.reserve('current', 1), b.reserve('current', 1), a.reserve('current', 1)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      expect((await client.query('SELECT reserved_encryptions FROM audit_key_budgets')).rows).toEqual([{ reserved_encryptions: '16777216' }]);
      await expect(b.reserve('current', 1)).rejects.toThrow(/^AUDIT_BUDGET_UNAVAILABLE$/);
    });
  });

  it('commits reservations independently before tenant rollback; ciphertext survives pg/Drizzle round-trip', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      const { keys, now, metadata } = auditFixture((await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now);
      const store = new AuditBudgetStore(fixture.createPool());
      const codec = new AesGcmAuditCodec(keys);
      const row = codec.encrypt(metadata, { chargedMinutes: 0, outcome: 'BOOKING_CREATED' }, await store.reserve('current', 1), now);
      await client.query('INSERT INTO tenants VALUES ($1)', [metadata.tenantId]);
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [metadata.tenantId]);
      const db = drizzle(client, { logger: false });
      await db.insert(auditLogs).values({ ...row, nonce: Buffer.from(row.nonce), ciphertext: Buffer.from(row.ciphertext), authTag: Buffer.from(row.authTag) });
      await client.query('ROLLBACK');
      expect((await client.query('SELECT reserved_encryptions FROM audit_key_budgets')).rows).toEqual([{ reserved_encryptions: '1' }]);
      expect((await db.select().from(auditLogs))).toHaveLength(0);
      const next = codec.encrypt(metadata, { chargedMinutes: 0, outcome: 'BOOKING_CREATED' }, await store.reserve('current', 1), now);
      await db.insert(auditLogs).values({ ...next, nonce: Buffer.from(next.nonce), ciphertext: Buffer.from(next.ciphertext), authTag: Buffer.from(next.authTag) });
      expect(codec.decrypt((await db.select().from(auditLogs))[0]!, now)).toEqual({ chargedMinutes: 0, outcome: 'BOOKING_CREATED' });
      await expect(db.insert(auditLogs).values({ ...next, auditId: randomUUID(), nonce: Buffer.from(next.nonce), ciphertext: Buffer.from(next.ciphertext), authTag: Buffer.from(next.authTag) }))
        .rejects.toMatchObject({ cause: { code: '23505' } });
      expect((await client.query('SELECT reserved_encryptions FROM audit_key_budgets')).rows).toEqual([{ reserved_encryptions: '2' }]);
    });
  });

  it('checks registration/cap/idempotency generations without manufacturing missing keys or budgets', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client);
      const keys = KeyringSnapshot.parse(JSON.stringify(keyringConfig()));
      await expect(verifyKeyConfiguration(client, keys)).rejects.toThrow(/^KEY_CONFIGURATION_INVALID$/);
      await registerAuditKey(client, 'current'); await verifyKeyConfiguration(client, keys);
      await client.query('UPDATE audit_key_budgets SET reserved_encryptions=16777216');
      await expect(verifyKeyConfiguration(client, keys)).rejects.toThrow(/^KEY_CONFIGURATION_INVALID$/);
      // Restoring this value is solely a fixture mutation, not a reset API.
      await client.query('UPDATE audit_key_budgets SET reserved_encryptions=0');
      const tenant = randomUUID(); await client.query('INSERT INTO tenants VALUES ($1)', [tenant]);
      await client.query(`INSERT INTO call_sessions (call_id,tenant_id,provider_profile_ref,admission_key,idempotency_key_id,ai_state,usage_state,first_seen_at,expires_at)
        VALUES ($1,$2,'fixture',$3,'missing','ADMITTED','PENDING',clock_timestamp(),clock_timestamp()+interval '1 day')`, [randomUUID(), tenant, randomBytes(32)]);
      await expect(verifyKeyConfiguration(client, keys)).rejects.toThrow(/^KEY_CONFIGURATION_INVALID$/);
      await client.query("UPDATE call_sessions SET idempotency_key_id='current'");
      await verifyKeyConfiguration(client, keys);
    });
  });

  it('authenticates live audit, permits old read keys, and rejects wrong material/corruption instead of returning an empty audit', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      const { config, keys, metadata, now } = auditFixture((await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now);
      const codec = new AesGcmAuditCodec(keys);
      const store = new AuditBudgetStore(fixture.createPool());
      const row = codec.encrypt(metadata, { chargedMinutes: null, outcome: null }, await store.reserve('current', 1), now);
      await client.query('INSERT INTO tenants VALUES ($1)', [row.tenantId]);
      await drizzle(client).insert(auditLogs).values({ ...row, nonce: Buffer.from(row.nonce), ciphertext: Buffer.from(row.ciphertext), authTag: Buffer.from(row.authTag) });
      config.audit.keys.push({ id: 'next', secret_hex: randomBytes(32).toString('hex') }); config.audit.write_key_id = 'next';
      await registerAuditKey(client, 'next');
      await verifyKeyConfiguration(client, KeyringSnapshot.parse(JSON.stringify(config)));
      const actualOld = config.audit.keys[0]!.secret_hex;
      config.audit.keys[0]!.secret_hex = randomBytes(32).toString('hex');
      await expect(verifyKeyConfiguration(client, KeyringSnapshot.parse(JSON.stringify(config)))).rejects.toThrow(/^KEY_CONFIGURATION_INVALID$/);
      config.audit.keys[0]!.secret_hex = actualOld;
      await client.query("UPDATE audit_logs SET auth_tag=decode(repeat('00',16),'hex')");
      await expect(verifyKeyConfiguration(client, keys)).rejects.toThrow(/^KEY_CONFIGURATION_INVALID$/);
      // Expired records must not be decrypted even when their key is absent.
      await client.query("UPDATE audit_logs SET hour_start='2000-01-01',expires_at='2000-01-31'");
      config.audit.keys.shift();
      await verifyKeyConfiguration(client, KeyringSnapshot.parse(JSON.stringify(config)));
    });
  });

  it('registers a configured kid via the explicit local CLI; repeat cannot reset a counter or echo secrets', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client);
      const config = keyringConfig();
      const url = new URL(`postgresql://gloso_test@127.0.0.1:55487/${fixture.databaseName}`); url.searchParams.set('host', fixture.socketDirectory);
      const env = { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock',
        LOCAL_DATABASE_URL: url.toString(), LOCAL_CONFIRM_DATABASE: fixture.databaseName, LOCAL_KEYRING_JSON: JSON.stringify(config),
        DATABASE_URL: 'PII_SENTINEL', PGOPTIONS: '-c bad_setting=PII_SENTINEL' };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await execute(process.execPath, ['--import', 'tsx', 'src/commands/audit-key-register.ts', '--key-id', 'current'],
          { cwd: resolve(import.meta.dirname, '../..'), env, timeout: 10_000 });
        expect(result.stdout).toBe('');
        expect(JSON.parse(result.stderr.trim())).toEqual({ module: 'audit', code: 'AUDIT_KEY_REGISTERED' });
        if (attempt === 0) await client.query('UPDATE audit_key_budgets SET reserved_encryptions=7');
      }
      expect((await client.query('SELECT reserved_encryptions FROM audit_key_budgets')).rows).toEqual([{ reserved_encryptions: '7' }]);
    });
  });

  it('authenticates every unexpired audit page, including corruption after the first 100 rows', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
      const { keys, metadata, now } = auditFixture((await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now);
      await client.query('INSERT INTO tenants VALUES ($1)', [metadata.tenantId]);
      const permit = await new AuditBudgetStore(fixture.createPool()).reserve('current', 101);
      const codec = new AesGcmAuditCodec(keys);
      const rows = Array.from({ length: 101 }, () => {
        const row = codec.encrypt({ ...metadata, auditId: randomUUID() }, { chargedMinutes: null, outcome: null }, permit, now);
        return { ...row, nonce: Buffer.from(row.nonce), ciphertext: Buffer.from(row.ciphertext), authTag: Buffer.from(row.authTag) };
      });
      await drizzle(client, { logger: false }).insert(auditLogs).values(rows);
      await verifyKeyConfiguration(client, keys);
      await client.query("UPDATE audit_logs SET auth_tag=decode(repeat('00',16),'hex') WHERE audit_id=(SELECT audit_id FROM audit_logs ORDER BY audit_id DESC LIMIT 1)");
      await expect(verifyKeyConfiguration(client, keys)).rejects.toThrow(/^KEY_CONFIGURATION_INVALID$/);
    });
  });
});
