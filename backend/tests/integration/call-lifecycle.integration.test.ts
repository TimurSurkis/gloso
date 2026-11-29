import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { PgCallLifecycleRepository } from '../../src/infrastructure/database/call-lifecycle-repository.js';
import { ApplyAiFacts } from '../../src/modules/calls/application/apply-ai-facts.js';
import { withLifecycleFixture } from '../helpers/lifecycle-fixtures.js';
import { testPermit } from '../helpers/keyring.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { AuditBudgetStore, registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { auditLogs } from '../../src/infrastructure/database/schema.js';

describe('one-commit call/usage/audit lifecycle, internal trusted facts only', () => {
  it('creates CONNECTED audit then settles 39+3=42 exactly once; replay/late connected do not rewrap', async () => {
    await withLifecycleFixture(async (d) => {
      expect(await d.apply(d.connected())).toEqual({ status: 'APPLIED' });
      expect((await d.audit()).payload).toEqual({ chargedMinutes: null, outcome: null });
      expect((await d.session()).aiState).toBe('ACTIVE');
      expect(await d.apply(d.final())).toEqual({ status: 'APPLIED' });
      const audit = await d.audit();
      expect(audit.payload).toEqual({ chargedMinutes: 3, outcome: null });
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '42' }]);
      expect((await d.client.query('SELECT state,call_id,owner_version FROM call_gates')).rows).toEqual([{ state: 'IDLE', call_id: null, owner_version: '2' }]);
      expect(await d.apply(d.final())).toEqual({ status: 'REPLAY' });
      expect(await d.apply(d.connected())).toEqual({ status: 'REPLAY' });
      expect((await d.audit()).row).toEqual(audit.row);
      expect((await d.client.query('SELECT category,code FROM technical_alerts')).rows).toEqual([{ category: 'PILOT_MINUTES_EXHAUSTED', code: 'MINUTES_EXHAUSTED' }]);
      const session = await d.session();
      expect(session.expiresAt).toEqual(d.expiresAt);
      expect(session.aiStartHour!.getTime() % 3_600_000).toBe(0);
      expect(session.aiEndHour!.getTime() % 3_600_000).toBe(0);
    });
  });

  it('accepts authoritative final before connected, distinguishes connected zero from no AI', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.final(0));
      expect((await d.audit()).payload.chargedMinutes).toBe(0);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
      expect((await d.session()).auditState).toBe('LINKED');
    });
    await withLifecycleFixture(async (d) => {
      await d.apply({ type: 'ENDED', presence: 'NOT_CONNECTED', endedAt: d.end });
      expect(await d.session()).toMatchObject({ aiState: 'ENDED', aiPresence: 'NOT_CONNECTED', usageState: 'SETTLED', chargedMinutes: 0, auditState: 'NONE' });
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('known end/unknown duration releases only capacity, then verified duration settles once without clearing a persistent recovery flag', async () => {
    await withLifecycleFixture(async (d) => {
      await d.client.query('UPDATE pilot_usage SET usage_recovery_required=true');
      await d.apply(d.final(null));
      expect(await d.session()).toMatchObject({ aiState: 'ENDED', usageState: 'PENDING', chargedMinutes: null, usageAlertRecorded: true });
      expect((await d.client.query('SELECT state FROM call_gates')).rows).toEqual([{ state: 'IDLE' }]);
      expect((await d.audit()).payload.chargedMinutes).toBeNull();
      await d.apply(d.final(61)); await d.apply(d.final(61));
      expect((await d.audit()).payload.chargedMinutes).toBe(2);
      expect((await d.client.query('SELECT used_minutes,usage_recovery_required FROM pilot_usage')).rows)
        .toEqual([{ used_minutes: '41', usage_recovery_required: true }]);
      const alerts = (await d.client.query('SELECT category,expires_at FROM technical_alerts ORDER BY category')).rows;
      expect(alerts).toHaveLength(2);
      expect(alerts.find((row) => row.category === 'USAGE_UNRESOLVED')?.expires_at).toEqual(d.expiresAt);
    });
  });

  it('END_UNCONFIRMED never infers a finish from expired lease, never charges or creates an AI audit', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply({ type: 'END_UNCONFIRMED' }); await d.apply({ type: 'END_UNCONFIRMED' });
      expect(await d.session()).toMatchObject({ aiState: 'END_UNCONFIRMED', chargedMinutes: null, auditState: 'NONE' });
      expect((await d.client.query('SELECT state,owner_version FROM call_gates')).rows).toEqual([{ state: 'BUSY', owner_version: '1' }]);
      expect((await d.client.query('SELECT code FROM technical_alerts')).rows).toEqual([{ code: 'AI_END_UNCONFIRMED' }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('conflicting final signals once without correcting prior minutes, hours or authenticated audit', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.final(60)); const before = (await d.audit()).row;
      expect(await d.apply(d.final(59))).toEqual({ status: 'REPLAY' });
      expect(await d.apply(d.final(61))).toEqual({ status: 'FINAL_CONFLICT' });
      expect(await d.apply(d.final(61))).toEqual({ status: 'FINAL_CONFLICT' });
      expect((await d.audit()).row).toEqual(before);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '40' }]);
      expect((await d.client.query("SELECT code FROM technical_alerts WHERE category='USAGE_UNRESOLVED'")).rows).toEqual([{ code: 'AI_FINAL_CONFLICT' }]);
    });
  });

  it('rolls back audit/session/usage/gate/alerts together after a later SQL failure and redacts raw driver cause', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.connected()); const before = (await d.audit()).row;
      await d.client.query(`CREATE FUNCTION pg_temp.fail_usage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PII_SENTINEL'; END $$;
        CREATE TRIGGER fail_usage BEFORE UPDATE ON pilot_usage FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_usage()`);
      const error = await d.apply(d.final()).catch((error: unknown) => error);
      expect(error).toMatchObject({ message: 'CALL_LIFECYCLE_FAILED' }); expect(error).not.toHaveProperty('cause');
      expect((await d.audit()).row).toEqual(before);
      expect(await d.session()).toMatchObject({ aiState: 'ACTIVE', usageState: 'PENDING', chargedMinutes: null });
      expect((await d.client.query('SELECT state FROM call_gates')).rows).toEqual([{ state: 'BUSY' }]);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM technical_alerts')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('does not bypass an unauthentic live audit to settle usage, but skips decrypt for expired/DETACHED audit', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.connected());
      await d.client.query("UPDATE audit_logs SET auth_tag=decode(repeat('00',16),'hex')");
      await expect(d.apply(d.final())).rejects.toThrow(/^CALL_LIFECYCLE_FAILED$/);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
      await d.client.query("UPDATE audit_logs SET hour_start='2000-01-01',expires_at='2000-01-31'");
      await d.apply(d.final());
      expect(await d.session()).toMatchObject({ auditState: 'DETACHED', auditId: null, usageState: 'SETTLED' });
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
      await d.apply(d.final());
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('rolls back if crypto permit is unavailable or usage/gate versions overflow', async () => {
    await withLifecycleFixture(async (d) => {
      await expect(d.useCase.execute(d.identity, d.final(), testPermit('current', 0))).rejects.toThrow('CALL_LIFECYCLE_FAILED');
      await d.client.query('UPDATE call_gates SET owner_version=9223372036854775807');
      await expect(d.apply(d.final())).rejects.toThrow('CALL_LIFECYCLE_FAILED');
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('settles during pause/offboarding/expired pilot without resetting Calendar recovery or resource configuration', async () => {
    await withLifecycleFixture(async (d) => {
      await d.client.query("UPDATE tenant_config SET admission_paused=true,lifecycle='OFFBOARDING',offboarded_at=$1,erase_after=$1::timestamptz+interval '336 hours'", [d.now]);
      await d.client.query('UPDATE pilot_usage SET ends_at=$1', [new Date(d.now.getTime() - 1000)]);
      await d.client.query("UPDATE booking_gates SET state='RECOVERY_REQUIRED',owner_version=7,recovery_alert_recorded=true");
      const gate = (await d.client.query('SELECT * FROM booking_gates')).rows;
      await d.apply(d.final());
      expect((await d.client.query('SELECT * FROM booking_gates')).rows).toEqual(gate);
      expect((await d.client.query('SELECT used_minutes,expiry_alert_recorded,minutes_alert_recorded FROM pilot_usage')).rows)
        .toEqual([{ used_minutes: '42', expiry_alert_recorded: true, minutes_alert_recorded: true }]);
      expect((await d.client.query('SELECT category FROM technical_alerts ORDER BY category')).rows)
        .toEqual([{ category: 'PILOT_EXPIRED' }, { category: 'PILOT_MINUTES_EXHAUSTED' }]);
    });
  });

  it('rejects wrong tenant/expired/rejected sessions and invalid facts without resurrecting or partially persisting input', async () => {
    await withLifecycleFixture(async (d) => {
      expect(await d.useCase.execute({ ...d.identity, tenantId: randomUUID() }, d.final(), d.permit)).toEqual({ status: 'CALL_UNAVAILABLE' });
      await expect(d.apply({ ...d.final(), aiSeconds: -1, request: 'PII_SENTINEL' })).rejects.toThrow('CALL_FACTS_INVALID');
      await d.client.query("UPDATE call_gates SET state='IDLE',call_id=NULL,lease_until=NULL");
      await d.client.query("UPDATE call_sessions SET ai_state='REJECTED',usage_state='NOT_APPLICABLE'");
      expect(await d.apply(d.final())).toEqual({ status: 'REJECTED' });
      await d.client.query('UPDATE call_sessions SET first_seen_at=$1,expires_at=$2',
        [new Date(d.now.getTime() - 8 * 86_400_000), new Date(d.now.getTime() - 86_400_000)]);
      expect(await d.apply(d.final())).toEqual({ status: 'CALL_UNAVAILABLE' });
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
    });
  });

  it('can replay without quota or audit access after DETACHED, without resurrecting its old record', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.final());
      expect(await d.useCase.execute(d.identity, d.final(), testPermit('current', 0))).toEqual({ status: 'REPLAY' });
      const badCodec = { decrypt: vi.fn(), encrypt: () => { throw new Error('PII_SENTINEL crypto'); } };
      const other = new ApplyAiFacts(new PgCallLifecycleRepository(d.fixture.createPool(), badCodec));
      // No write is needed on detached replay; no live decode is attempted.
      await d.client.query("UPDATE call_sessions SET audit_state='DETACHED',audit_id=NULL");
      expect(await other.execute(d.identity, d.final(), d.permit)).toEqual({ status: 'REPLAY' });
      expect(badCodec.decrypt).not.toHaveBeenCalled();
    });
  });

  it('two independent worker processes wait on the tenant lock, then settle only once', async () => {
    await withLifecycleFixture(async (d) => {
      const url = new URL(`postgresql://gloso_test@127.0.0.1:55487/${d.fixture.databaseName}`); url.searchParams.set('host', d.fixture.socketDirectory);
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [d.identity.tenantId]);
      const commands = [0, 1].map(() => promisify(execFile)(process.execPath, ['--import', 'tsx', 'tests/helpers/lifecycle-worker.ts'], {
        cwd: resolve(import.meta.dirname, '../..'), timeout: 20_000,
        env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', PROVIDER_MODE: 'mock', LOCAL_DATABASE_URL: url.toString(),
          LOCAL_CONFIRM_DATABASE: d.fixture.databaseName, LOCAL_KEYRING_JSON: JSON.stringify(d.config),
          TEST_LIFECYCLE_INPUT: JSON.stringify({ ...d.identity, startedAt: d.start.toISOString(), endedAt: d.end.toISOString(), aiSeconds: 180 }) },
      }));
      const results = Promise.allSettled(commands);
      try {
        let waiting = 0;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          waiting = (await d.client.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid)
            WHERE a.application_name='gloso_lifecycle_worker' AND l.locktype='advisory' AND NOT l.granted`)).rows[0].n as number;
          if (waiting === 2) break;
          await delay(20);
        }
        expect(waiting).toBe(2);
      } finally { await blocker.query('COMMIT'); await results; }
      const statuses: string[] = [];
      for (const result of await results) {
        if (result.status !== 'fulfilled') throw new Error('LIFECYCLE_WORKER_TEST_FAILED');
        expect(result.value.stderr).toBe('');
        statuses.push((JSON.parse(result.value.stdout) as { status: string }).status);
      }
      expect(statuses.sort()).toEqual(['APPLIED', 'REPLAY']);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '42' }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 1 }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM technical_alerts')).rows).toEqual([{ n: 1 }]);
    });
  });

  it('late verified end moves only a live provisional audit bucket; unknown seconds are never inferred from it', async () => {
    await withLifecycleFixture(async (d) => {
      const boundary = Math.floor(d.now.getTime() / 3_600_000) * 3_600_000 - 3_600_000;
      const startedAt = new Date(boundary - 61_000); const endedAt = new Date(boundary + 1000);
      await d.apply({ type: 'ENDED', presence: 'CONNECTED', startedAt, endedAt: null, aiSeconds: 62 });
      const before = await d.audit();
      expect(before.row.hourStart.getTime()).toBe(boundary - 3_600_000);
      await d.apply({ type: 'ENDED', presence: 'CONNECTED', startedAt, endedAt, aiSeconds: null });
      const after = await d.audit();
      expect(after.row.hourStart.getTime()).toBe(boundary);
      expect(after.row.expiresAt.getTime()).toBe(boundary + 720 * 3_600_000);
      expect(after.row.revision).toBe(before.row.revision + 1n);
      expect(after.payload).toEqual(before.payload);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '41' }]);
    });
  });

  it('does not release a newer call gate while settling an older ENDED/PENDING session', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.final(null));
      const newer = randomUUID();
      await d.client.query(`INSERT INTO call_sessions (call_id,tenant_id,provider_profile_ref,admission_key,idempotency_key_id,ai_state,usage_state,first_seen_at,expires_at)
        SELECT $1,tenant_id,'fixture',decode(repeat('01',32),'hex'),'current','ADMITTED','PENDING',first_seen_at,expires_at FROM call_sessions WHERE call_id=$2`, [newer, d.identity.callId]);
      await d.client.query("UPDATE call_gates SET state='BUSY',call_id=$1,owner_version=owner_version+1", [newer]);
      const gate = (await d.client.query('SELECT * FROM call_gates')).rows;
      await d.apply(d.final(180));
      expect((await d.client.query('SELECT * FROM call_gates')).rows).toEqual(gate);
    });
  });

  it('retries only nonce uniqueness after complete rollback and consumes a fresh permit for the second attempt', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.connected()); const existing = (await d.audit()).row;
      const tenant = randomUUID(); await d.client.query('INSERT INTO tenants VALUES ($1)', [tenant]);
      const seed = d.codec.encrypt({ auditId: randomUUID(), tenantId: tenant, hourStart: existing.hourStart,
        expiresAt: existing.expiresAt, revision: 0n }, { chargedMinutes: null, outcome: null }, d.permit, d.now);
      await d.db.insert(auditLogs).values({ ...seed, nonce: Buffer.from(seed.nonce), ciphertext: Buffer.from(seed.ciphertext), authTag: Buffer.from(seed.authTag) });
      const consumes = vi.fn(() => d.permit.consume());
      let attempts = 0;
      // Fixture fault injection only: first SQL write collides with a different
      // authenticated row. It must roll back, so that invalid nonce/tag pair
      // can never commit. The second attempt is entirely normal AES-GCM.
      const collisionCodec = { decrypt: d.codec.decrypt.bind(d.codec), encrypt: (...args: Parameters<AesGcmAuditCodec['encrypt']>) => {
        const row = d.codec.encrypt(...args); attempts += 1;
        return attempts === 1 ? { ...row, nonce: seed.nonce } : row;
      } };
      const useCase = new ApplyAiFacts(new PgCallLifecycleRepository(d.fixture.createPool(), collisionCodec));
      await useCase.execute(d.identity, d.final(), { keyId: 'current', consume: consumes });
      expect(attempts).toBe(2); expect(consumes).toHaveBeenCalledTimes(2);
      expect((await d.audit()).payload.chargedMinutes).toBe(3);
      expect((await d.audit()).row.revision).toBe(existing.revision + 1n);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '42' }]);
    });
  });

  it('writes with the new key only on actual mutation; replay does not silently rotate the live audit', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.connected());
      d.config.audit.keys.push({ id: 'next', secret_hex: randomBytes(32).toString('hex') });
      d.config.audit.write_key_id = 'next'; await registerAuditKey(d.client, 'next');
      const codec = new AesGcmAuditCodec(KeyringSnapshot.parse(JSON.stringify(d.config)));
      const useCase = new ApplyAiFacts(new PgCallLifecycleRepository(d.fixture.createPool(), codec));
      const permit = await new AuditBudgetStore(d.fixture.createPool()).reserve('next', 3);
      await useCase.execute(d.identity, d.connected(), permit);
      expect((await d.audit()).row.keyId).toBe('current');
      await useCase.execute(d.identity, d.final(), permit);
      const row = (await d.db.select().from(auditLogs))[0]!;
      expect(row.keyId).toBe('next');
      expect(codec.decrypt(row, d.now).chargedMinutes).toBe(3);
    });
  });

  it('refreshes result from FAILED to unknown to Relay success without a second charge or modifying operation state', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.connected());
      const failed = randomUUID(); const relay = randomUUID();
      await d.client.query(`INSERT INTO operations (operation_id,tenant_id,call_id,kind,operation_key,status,
        provider_profile_ref,calendar_ref,external_ref,first_seen_at,expires_at)
        VALUES ($1,$2,$3,'BOOKING',$4,'FAILED','fixture','fixture-calendar','gloso12345',$5,$6)`,
        [failed, d.identity.tenantId, d.identity.callId, randomBytes(32), d.now, d.expiresAt]);
      await d.apply(d.connected()); expect((await d.audit()).payload.outcome).toBe('ERROR');
      await d.client.query(`INSERT INTO operations (operation_id,tenant_id,call_id,kind,operation_key,status,
        provider_profile_ref,owner_token,first_seen_at,expires_at) VALUES ($1,$2,$3,'RELAY_SMS',$4,'PENDING','fixture',$5,$6,$7)`,
        [relay, d.identity.tenantId, d.identity.callId, randomBytes(32), randomUUID(), d.now, d.expiresAt]);
      await d.client.query("UPDATE call_sessions SET handling_state='IN_PROGRESS',primary_operation_id=$1,primary_operation_kind='RELAY_SMS'", [relay]);
      await d.apply(d.final(61)); expect((await d.audit()).payload).toEqual({ chargedMinutes: 2, outcome: null });
      await d.client.query("UPDATE operations SET status='COMPLETED',dispatch_state='AUTHORIZED',dispatch_attempt=1,result_code='ACCEPTED_BY_PROVIDER' WHERE operation_id=$1", [relay]);
      await d.client.query("UPDATE call_sessions SET handling_state='HANDLED'");
      await d.apply(d.final(61));
      expect((await d.audit()).payload).toEqual({ chargedMinutes: 2, outcome: 'RELAY_SENT' });
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '41' }]);
      expect((await d.client.query('SELECT status FROM operations WHERE operation_id=$1', [relay])).rows).toEqual([{ status: 'COMPLETED' }]);
    });
  });

  it('preserves BOOKING_CREATED despite failed child SMS and never initiates a replacement operation', async () => {
    await withLifecycleFixture(async (d) => {
      const booking = randomUUID();
      await d.client.query(`INSERT INTO operations (operation_id,tenant_id,call_id,kind,operation_key,status,
        provider_profile_ref,calendar_ref,external_ref,result_code,dispatch_state,dispatch_attempt,first_seen_at,expires_at)
        VALUES ($1,$2,$3,'BOOKING',$4,'COMPLETED','fixture','fixture-calendar','gloso12345','BOOKED','AUTHORIZED',1,$5,$6)`,
        [booking, d.identity.tenantId, d.identity.callId, randomBytes(32), d.now, d.expiresAt]);
      await d.client.query(`INSERT INTO operations (operation_id,tenant_id,call_id,kind,operation_key,status,
        provider_profile_ref,parent_operation_id,parent_kind,result_code,first_seen_at,expires_at)
        VALUES ($1,$2,$3,'BOOKING_SMS',$4,'FAILED','fixture',$5,'BOOKING','NOT_SENT',$6,$7)`,
        [randomUUID(), d.identity.tenantId, d.identity.callId, randomBytes(32), booking, d.now, d.expiresAt]);
      await d.client.query("UPDATE call_sessions SET handling_state='HANDLED',primary_operation_id=$1,primary_operation_kind='BOOKING'", [booking]);
      await d.apply(d.final());
      expect((await d.audit()).payload).toEqual({ chargedMinutes: 3, outcome: 'BOOKING_CREATED' });
      expect((await d.client.query('SELECT count(*)::int AS n FROM operations')).rows).toEqual([{ n: 2 }]);
      expect((await d.session()).handlingState).toBe('HANDLED');
    });
  });

  it('checks call expiry after waiting for locks, not at transaction-start or before acquiring capacity', async () => {
    await withLifecycleFixture(async (d) => {
      d.pool.options.application_name = 'gloso_lifecycle_expiry_wait';
      await d.client.query("UPDATE call_sessions SET expires_at=clock_timestamp()+interval '2 seconds'");
      const blocker = await d.fixture.connect(); await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [d.identity.tenantId]);
      const pending = Promise.allSettled([d.apply(d.final())]);
      try {
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const locks = await d.client.query(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
            WHERE a.application_name='gloso_lifecycle_expiry_wait' AND l.locktype='advisory' AND NOT l.granted`);
          if (locks.rowCount !== 0) { waiting = true; break; }
          await delay(10);
        }
        expect(waiting).toBe(true);
        await d.client.query('SELECT pg_sleep(2.1)');
      } finally { await blocker.query('COMMIT'); await pending; }
      const result = (await pending)[0]!;
      expect(result.status).toBe('fulfilled');
      if (result.status === 'fulfilled') expect(result.value).toEqual({ status: 'CALL_UNAVAILABLE' });
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
      expect((await d.client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('limits nonce collision retries to three and leaves all business state unchanged on exhaustion', async () => {
    await withLifecycleFixture(async (d) => {
      await d.apply(d.connected()); const existing = (await d.audit()).row;
      const tenant = randomUUID(); await d.client.query('INSERT INTO tenants VALUES ($1)', [tenant]);
      const seed = d.codec.encrypt({ auditId: randomUUID(), tenantId: tenant, hourStart: existing.hourStart,
        expiresAt: existing.expiresAt, revision: 0n }, { chargedMinutes: null, outcome: null }, d.permit, d.now);
      await d.db.insert(auditLogs).values({ ...seed, nonce: Buffer.from(seed.nonce), ciphertext: Buffer.from(seed.ciphertext), authTag: Buffer.from(seed.authTag) });
      const encrypt = vi.fn((...args: Parameters<AesGcmAuditCodec['encrypt']>) => ({ ...d.codec.encrypt(...args), nonce: seed.nonce }));
      const useCase = new ApplyAiFacts(new PgCallLifecycleRepository(d.fixture.createPool(), { decrypt: d.codec.decrypt.bind(d.codec), encrypt }));
      await expect(useCase.execute(d.identity, d.final(), d.permit)).rejects.toThrow(/^CALL_LIFECYCLE_FAILED$/);
      expect(encrypt).toHaveBeenCalledTimes(3);
      expect((await d.audit()).row).toEqual(existing);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
      expect((await d.client.query('SELECT state FROM call_gates')).rows).toEqual([{ state: 'BUSY' }]);
      expect(await d.session()).toMatchObject({ usageState: 'PENDING', chargedMinutes: null });
    });
  });

  it('returns/discards its pool checkout even if BEGIN fails before the transaction body', async () => {
    await withLifecycleFixture(async (d) => {
      const pool = d.fixture.createPool();
      pool.on('connect', (client) => {
        Object.defineProperty(client, 'query', { value: () => { throw new Error('PII_SENTINEL begin error'); } });
      });
      const useCase = new ApplyAiFacts(new PgCallLifecycleRepository(pool, d.codec));
      await expect(useCase.execute(d.identity, d.final(), d.permit)).rejects.toThrow(/^CALL_LIFECYCLE_FAILED$/);
      expect(pool.totalCount).toBe(0);
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '39' }]);
    });
  });

  it('does not retry an unknown COMMIT response; replay observes the committed settlement instead of charging twice', async () => {
    await withLifecycleFixture(async (d) => {
      const pool = d.fixture.createPool(); let commits = 0;
      pool.on('connect', (client) => {
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        Object.defineProperty(client, 'query', { value: (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text;
          if (text.trim().toLowerCase() === 'commit') {
            commits += 1;
            return original(...args).then(() => { throw new Error('PII_SENTINEL lost commit response'); });
          }
          return original(...args);
        } });
      });
      const useCase = new ApplyAiFacts(new PgCallLifecycleRepository(pool, d.codec));
      await expect(useCase.execute(d.identity, d.final(), d.permit)).rejects.toThrow(/^CALL_LIFECYCLE_FAILED$/);
      expect(commits).toBe(1);
      expect(await d.apply(d.final())).toEqual({ status: 'REPLAY' });
      expect((await d.client.query('SELECT used_minutes FROM pilot_usage')).rows).toEqual([{ used_minutes: '42' }]);
      expect((await d.audit()).payload.chargedMinutes).toBe(3);
    });
  });
});
