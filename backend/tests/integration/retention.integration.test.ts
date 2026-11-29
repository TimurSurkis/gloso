import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { cleanupExpiredData, cleanupTenant } from '../../src/infrastructure/database/retention.js';
import { withRetentionDatabase } from '../helpers/retention-fixtures.js';

describe('retention under tenant locks, without side effects or fabricated outcomes', () => {
  it('deletes an uncertain booking chain but preserves minimal gates/usage and unchanged live audit', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant();
      const audit = await data.audit(tenant, -8);
      const call = await data.call(tenant, { aiState: 'END_UNCONFIRMED', aiPresence: 'CONNECTED',
        aiStartHour: new Date(Math.floor(data.at(-8).getTime() / 3_600_000) * 3_600_000), auditState: 'LINKED', auditId: audit });
      const booking = await data.operation(tenant, call);
      await data.operation(tenant, call, { kind: 'BOOKING_SMS', parentOperationId: booking, parentKind: 'BOOKING', calendarRef: null });
      await client.query("UPDATE call_sessions SET handling_state='UNCERTAIN',primary_operation_id=$1,primary_operation_kind='BOOKING' WHERE call_id=$2", [booking, call]);
      await client.query("UPDATE call_gates SET state='BUSY',call_id=$1,lease_until=$2 WHERE tenant_id=$3", [call, data.at(-2), tenant]);
      await client.query("UPDATE booking_gates SET state='RECOVERY_REQUIRED',call_id=$1,operation_id=$2,operation_kind='BOOKING',operation_expires_at=$3,recovery_alert_recorded=true WHERE tenant_id=$4", [call, booking, data.at(-1), tenant]);
      await client.query(`INSERT INTO booking_recovery_checks VALUES ($1,$2,7,0,$3,$4,'BOOKING',$5,'NOT_FOUND','EVENT_READ',$6,$7)`,
        [tenant, randomUUID(), call, booking, data.at(-1), new Date(data.at(-1).getTime() - 300_000), data.at(-1)]);
      const before = (await client.query('SELECT * FROM audit_logs')).rows;
      await cleanupExpiredData(client);
      await cleanupExpiredData(client);
      expect((await client.query('SELECT * FROM audit_logs')).rows).toEqual(before);
      expect((await client.query('SELECT state,call_id,lease_until,owner_version FROM call_gates')).rows)
        .toEqual([{ state: 'RECOVERY_REQUIRED', call_id: null, lease_until: null, owner_version: '4' }]);
      expect((await client.query('SELECT * FROM booking_gates')).rows).toEqual([{
        tenant_id: tenant, state: 'RECOVERY_REQUIRED', owner_version: '8', call_id: null, operation_id: null,
        operation_kind: null, operation_expires_at: null, owner_token: null, lease_until: null, recovery_alert_recorded: true,
      }]);
      expect((await client.query('SELECT used_minutes,usage_recovery_required,expiry_alert_recorded,minutes_alert_recorded FROM pilot_usage')).rows)
        .toEqual([{ used_minutes: '42', usage_recovery_required: true, expiry_alert_recorded: true, minutes_alert_recorded: true }]);
      for (const table of ['call_sessions', 'operations', 'booking_recovery_checks', 'technical_alerts']) {
        expect((await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 0 }]);
      }
    });
  });

  it('does not expire a live operation/AI by lease, and does not reset existing recovery flags', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant();
      const call = await data.call(tenant, { firstSeenAt: data.at(-1), expiresAt: data.at(6) });
      const booking = await data.operation(tenant, call, { firstSeenAt: data.at(-1), expiresAt: data.at(6) });
      await client.query("UPDATE call_gates SET state='BUSY',call_id=$1,lease_until=$2 WHERE tenant_id=$3", [call, data.at(-0.5), tenant]);
      await client.query("UPDATE booking_gates SET state='BUSY',call_id=$1,operation_id=$2,operation_kind='BOOKING',operation_expires_at=$3,owner_token=$4,lease_until=$5 WHERE tenant_id=$6", [call, booking, data.at(6), randomUUID(), data.at(-0.5), tenant]);
      const before = (await client.query('SELECT * FROM booking_gates')).rows;
      await cleanupTenant(client, tenant);
      expect((await client.query('SELECT * FROM booking_gates')).rows).toEqual(before);
      expect((await client.query('SELECT count(*)::int AS n FROM operations')).rows).toEqual([{ n: 1 }]);
      expect((await client.query('SELECT usage_recovery_required FROM pilot_usage')).rows).toEqual([{ usage_recovery_required: false }]);
      const minimal = await data.tenant();
      await client.query("UPDATE booking_gates SET state='RECOVERY_REQUIRED',recovery_alert_recorded=true WHERE tenant_id=$1", [minimal]);
      await client.query("UPDATE call_gates SET state='RECOVERY_REQUIRED' WHERE tenant_id=$1", [minimal]);
      await client.query('UPDATE pilot_usage SET usage_recovery_required=true WHERE tenant_id=$1', [minimal]);
      await data.alert(minimal, true);
      await cleanupExpiredData(client);
      expect((await client.query('SELECT state,recovery_alert_recorded,owner_version FROM booking_gates WHERE tenant_id=$1', [minimal])).rows)
        .toEqual([{ state: 'RECOVERY_REQUIRED', recovery_alert_recorded: true, owner_version: '7' }]);
    });
  });

  it('detaches expired audit without decrypt and removes only expired admin/alerts/keys/evidence', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant();
      const audit = await data.audit(tenant, -31);
      const call = await data.call(tenant, { aiState: 'ENDED', firstSeenAt: data.at(-1), expiresAt: data.at(6), auditState: 'LINKED', auditId: audit });
      await data.alert(tenant, true); await data.alert(tenant, false);
      await data.key(tenant, true);
      await data.key(null, true); await data.key(null, false);
      await client.query(`INSERT INTO admin_actions VALUES ($1,$2,'ADMIN','CONFIG_CHANGED',$3,$4)`, [randomUUID(), tenant, data.at(-8), data.at(-1)]);
      await cleanupExpiredData(client);
      expect((await client.query('SELECT audit_state,audit_id FROM call_sessions WHERE call_id=$1', [call])).rows)
        .toEqual([{ audit_state: 'DETACHED', audit_id: null }]);
      expect((await client.query('SELECT count(*)::int AS n FROM audit_logs')).rows).toEqual([{ n: 0 }]);
      expect((await client.query('SELECT count(*)::int AS n FROM technical_alerts')).rows).toEqual([{ n: 1 }]);
      expect((await client.query('SELECT count(*)::int AS n FROM tenant_create_keys')).rows).toEqual([{ n: 1 }]);
      expect((await client.query('SELECT count(*)::int AS n FROM admin_actions')).rows).toEqual([{ n: 0 }]);
      expect((await client.query('SELECT usage_recovery_required FROM pilot_usage')).rows).toEqual([{ usage_recovery_required: false }]);
    });
  });

  it('erases due offboarding config/resources, retires live create key and retains only live audit/UUID', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant({ lifecycle: 'OFFBOARDING', offboardedAt: data.at(-15), eraseAfter: data.at(-1) });
      await data.audit(tenant, -15);
      await data.key(tenant, false);
      await data.alert(tenant, false);
      await client.query(`INSERT INTO services VALUES ($1,$2,'Fixture service',60,true)`, [randomUUID(), tenant]);
      await client.query("UPDATE booking_gates SET state='RECOVERY_REQUIRED',recovery_alert_recorded=true WHERE tenant_id=$1", [tenant]);
      const key = (await client.query('SELECT first_seen_at,expires_at FROM tenant_create_keys')).rows;
      await cleanupExpiredData(client);
      for (const table of ['tenant_config', 'services', 'pilot_usage', 'booking_gates', 'call_gates', 'technical_alerts']) {
        expect((await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 0 }]);
      }
      expect((await client.query('SELECT state,tenant_id FROM tenant_create_keys')).rows).toEqual([{ state: 'RETIRED', tenant_id: null }]);
      expect((await client.query('SELECT first_seen_at,expires_at FROM tenant_create_keys')).rows).toEqual(key);
      expect((await client.query('SELECT id FROM tenants')).rows).toEqual([{ id: tenant }]);
      // Only test the natural later-expiry path, not an application expiry API.
      await client.query("UPDATE audit_logs SET hour_start='2000-01-01',expires_at='2000-01-31'");
      await cleanupExpiredData(client);
      expect((await client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('preserves not-yet-due offboarding and refuses inconsistent due erasure with a live call', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant({ lifecycle: 'OFFBOARDING', offboardedAt: data.at(-1), eraseAfter: data.at(13) });
      await cleanupTenant(client, tenant);
      expect((await client.query('SELECT count(*)::int AS n FROM tenant_config')).rows).toEqual([{ n: 1 }]);
      await data.call(tenant, { firstSeenAt: data.at(-1), expiresAt: data.at(6) });
      await client.query('UPDATE tenant_config SET offboarded_at=$1,erase_after=$2', [data.at(-15), data.at(-1)]);
      await expect(cleanupTenant(client, tenant)).rejects.toThrow(/^RETENTION_FAILED$/);
      expect((await client.query('SELECT count(*)::int AS n FROM tenant_config')).rows).toEqual([{ n: 1 }]);
    });
  });

  it('rolls back prior recovery/usage updates when a later DELETE fails, without raw exception/cause', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant();
      const call = await data.call(tenant);
      await client.query("UPDATE call_gates SET state='BUSY',call_id=$1 WHERE tenant_id=$2", [call, tenant]);
      await client.query(`CREATE FUNCTION pg_temp.fixture_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'PII_SENTINEL raw error'; END $$;
        CREATE TRIGGER fixture_fail BEFORE DELETE ON call_sessions FOR EACH ROW EXECUTE FUNCTION pg_temp.fixture_fail()`);
      const error = await cleanupTenant(client, tenant).catch((error: unknown) => error);
      expect(error).toMatchObject({ message: 'RETENTION_FAILED' });
      expect(error).not.toHaveProperty('cause');
      expect(String(error)).not.toContain('PII_SENTINEL');
      expect((await client.query('SELECT state,call_id,owner_version FROM call_gates')).rows)
        .toEqual([{ state: 'BUSY', call_id: call, owner_version: '3' }]);
      expect((await client.query('SELECT used_minutes,usage_recovery_required FROM pilot_usage')).rows)
        .toEqual([{ used_minutes: '42', usage_recovery_required: false }]);
    });
  });

  it('serializes concurrent cleaners; repeated cleanup cannot advance gates or emit new alerts', async () => {
    await withRetentionDatabase(async (client, data, connect) => {
      const tenant = await data.tenant();
      const call = await data.call(tenant);
      await client.query("UPDATE call_gates SET state='BUSY',call_id=$1 WHERE tenant_id=$2", [call, tenant]);
      const other = await connect();
      await Promise.all([cleanupTenant(client, tenant), cleanupTenant(other, tenant)]);
      expect((await client.query('SELECT owner_version,state FROM call_gates')).rows).toEqual([{ owner_version: '4', state: 'RECOVERY_REQUIRED' }]);
      expect((await client.query('SELECT count(*)::int AS n FROM technical_alerts')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('uses fresh DB time after waiting for tenant locks, not transaction-start now()', async () => {
    await withRetentionDatabase(async (client, data, connect) => {
      const tenant = await data.tenant();
      const blocker = await connect();
      const worker = await connect();
      const call = await data.call(tenant, { firstSeenAt: data.at(-1), expiresAt: new Date(data.now.getTime() + 2000) });
      await client.query("UPDATE call_gates SET state='BUSY',call_id=$1 WHERE tenant_id=$2", [call, tenant]);
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenant]);
      const workerPid = (await worker.query('SELECT pg_backend_pid()')).rows[0]?.pg_backend_pid as number;
      const pending = cleanupTenant(worker, tenant);
      const result = Promise.allSettled([pending]);
      try {
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const locks = await client.query('SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype=$2 AND NOT granted', [workerPid, 'advisory']);
          if (locks.rowCount !== 0) { waiting = true; break; }
          await delay(10);
        }
        expect(waiting).toBe(true);
        await client.query('SELECT pg_sleep(2.1)');
      } finally { await blocker.query('COMMIT'); }
      expect((await result)[0]?.status).toBe('fulfilled');
      expect((await client.query('SELECT count(*)::int AS n FROM call_sessions')).rows).toEqual([{ n: 0 }]);
      expect((await client.query('SELECT usage_recovery_required FROM pilot_usage')).rows).toEqual([{ usage_recovery_required: true }]);
    });
  });

  it('drains more than 100 tenants/tombstones without skipping pages or retaining empty UUIDs', async () => {
    await withRetentionDatabase(async (client, data) => {
      // Deterministic synthetic anchors, allocated only in this private DB.
      await client.query(`INSERT INTO tenants SELECT ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid FROM generate_series(1,205) AS i`);
      await client.query(`INSERT INTO tenant_create_keys (key_digest,tenant_id,state,first_seen_at,expires_at)
        SELECT decode(lpad(to_hex(i),64,'0'),'hex'),NULL,'RETIRED',$1,$2 FROM generate_series(1,205) AS i`, [data.at(-8), data.at(-1)]);
      await cleanupExpiredData(client);
      expect((await client.query('SELECT count(*)::int AS n FROM tenants')).rows).toEqual([{ n: 0 }]);
      expect((await client.query('SELECT count(*)::int AS n FROM tenant_create_keys')).rows).toEqual([{ n: 0 }]);
    });
  });

  it('fails closed on bigint overflow and missing recovery anchors instead of wrapping/resetting', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant();
      const call = await data.call(tenant);
      await client.query("UPDATE call_gates SET state='BUSY',call_id=$1,owner_version=9223372036854775807 WHERE tenant_id=$2", [call, tenant]);
      await expect(cleanupTenant(client, tenant)).rejects.toThrow(/^RETENTION_FAILED$/);
      expect((await client.query('SELECT usage_recovery_required FROM pilot_usage')).rows).toEqual([{ usage_recovery_required: false }]);
      await client.query('DELETE FROM call_gates WHERE tenant_id=$1', [tenant]);
      await expect(cleanupTenant(client, tenant)).rejects.toThrow(/^RETENTION_FAILED$/);
      expect((await client.query('SELECT count(*)::int AS n FROM call_sessions')).rows).toEqual([{ n: 1 }]);
    });
  });

  it('removes settled/rejected expired sessions without inventing usage or recovery for completed work', async () => {
    await withRetentionDatabase(async (client, data) => {
      const tenant = await data.tenant();
      await data.call(tenant, { aiState: 'ENDED', aiPresence: 'NOT_CONNECTED', usageState: 'SETTLED', chargedMinutes: 0 });
      await data.call(tenant, { aiState: 'REJECTED', usageState: 'NOT_APPLICABLE' });
      await client.query("INSERT INTO audit_key_budgets (key_id,reserved_encryptions) VALUES ('fixture',100)");
      await cleanupExpiredData(client);
      expect((await client.query('SELECT used_minutes,usage_recovery_required FROM pilot_usage')).rows)
        .toEqual([{ used_minutes: '42', usage_recovery_required: false }]);
      expect((await client.query('SELECT state,owner_version FROM call_gates')).rows).toEqual([{ state: 'IDLE', owner_version: '3' }]);
      expect((await client.query('SELECT reserved_encryptions FROM audit_key_budgets')).rows).toEqual([{ reserved_encryptions: '100' }]);
    });
  });
});
