import { randomBytes, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import * as schema from '../../src/infrastructure/database/schema.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';

const first = new Date('2026-11-01T12:00:00Z');
const expiry = new Date('2026-11-08T12:00:00Z');
const auditExpiry = new Date('2026-12-01T12:00:00Z');

async function withSchema(run: (client: Client, data: ReturnType<typeof fixtures>) => Promise<void>) {
  await withTemporaryPostgres(async (fixture) => {
    const client = await fixture.connect();
    await runMigrations(client);
    await run(client, fixtures(client));
  });
}

function fixtures(client: Client) {
  const db = drizzle(client, { logger: false });
  return {
    db,
    async tenant() {
      const id = randomUUID();
      await db.insert(schema.tenants).values({ id });
      await db.insert(schema.tenantConfig).values({ tenantId: id, displayName: 'Fixture workshop', mode: 'RELAY',
        schedule: { schema_version: 1, weekly: {}, exceptions: [] }, createdAt: first, updatedAt: first });
      await db.insert(schema.pilotUsage).values({ tenantId: id });
      await db.insert(schema.callGates).values({ tenantId: id });
      await db.insert(schema.bookingGates).values({ tenantId: id });
      return id;
    },
    async call(tenantId: string, fields: Partial<typeof schema.callSessions.$inferInsert> = {}) {
      const callId = randomUUID();
      await db.insert(schema.callSessions).values({ tenantId, callId, providerProfileRef: 'fixture', admissionKey: randomBytes(32),
        idempotencyKeyId: 'fixture', aiState: 'ENDED', usageState: 'PENDING', firstSeenAt: first, expiresAt: expiry, ...fields });
      return callId;
    },
    async operation(tenantId: string, callId: string, fields: Partial<typeof schema.operations.$inferInsert> = {}) {
      const operationId = randomUUID();
      await db.insert(schema.operations).values({ tenantId, callId, operationId, kind: 'BOOKING', operationKey: randomBytes(32),
        providerProfileRef: 'fixture', calendarRef: 'fixture-calendar', externalRef: 'gloso12345',
        status: 'PENDING', ownerToken: randomUUID(), firstSeenAt: first, expiresAt: expiry, ...fields });
      return operationId;
    },
  };
}

async function rejects(client: Client, state: string, statement: string, values: unknown[] = []) {
  await expect(client.query(statement, values)).rejects.toMatchObject({ code: state });
}

describe('migrated SQL constraints (not application transition acceptance)', () => {
  it('separates tenants/config and enforces binding uniqueness, config ranges and offboarding deadline', async () => {
    await withSchema(async (client, data) => {
      const a = await data.tenant();
      const b = await data.tenant();
      // Synthetic configuration only, never a caller's contact.
      await client.query("UPDATE tenant_config SET voice_phone='+48123456789',voice_profile_ref='fixture' WHERE tenant_id=$1", [a]);
      await rejects(client, '23505', "UPDATE tenant_config SET voice_phone='+48123456789',voice_profile_ref='other' WHERE tenant_id=$1", [b]);
      for (const value of ['48123456789', '+0123456789', 'not-a-phone']) {
        await rejects(client, '23514', 'UPDATE tenant_config SET employee_phone=$1 WHERE tenant_id=$2', [value, a]);
      }
      for (const assignment of ["timezone='UTC'", 'config_version=-1', 'max_ai_seconds=0', 'horizon_days=366',
        "calendar_ref='primary',calendar_profile_ref='fixture'", "agent_ref='fixture'", "allowed_contact_countries=ARRAY[]::text[]",
        "schedule='{\"schema_version\":1,\"weekly\":{},\"exceptions\":[],\"request\":{}}'::jsonb"]) {
        await rejects(client, '23514', `UPDATE tenant_config SET ${assignment} WHERE tenant_id=$1`, [a]);
      }
      await rejects(client, '23514', "UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=$1,erase_after=$1::timestamptz+interval '337 hours' WHERE tenant_id=$2", [first, a]);
      await client.query("UPDATE tenant_config SET lifecycle='OFFBOARDING',offboarded_at=$1,erase_after=$1::timestamptz+interval '336 hours' WHERE tenant_id=$2", [first, a]);
      await rejects(client, '23503', 'DELETE FROM tenants WHERE id=$1', [a]);
      await rejects(client, '23514', 'INSERT INTO services (id,tenant_id,name,duration_minutes) VALUES ($1,$2,$3,0)', [randomUUID(), b, 'Fixture service']);
      const rows = await data.db.select().from(schema.tenantConfig);
      expect(rows.every((row) => row.configVersion === 0n)).toBe(true);
    });
  });

  it('allows 42/40 usage but rejects negative/unknown-as-zero settlement and simultaneous unfinished AI', async () => {
    await withSchema(async (client, data) => {
      const a = await data.tenant();
      const b = await data.tenant();
      await client.query('UPDATE pilot_usage SET used_minutes=42 WHERE tenant_id=$1', [a]);
      expect((await data.db.select().from(schema.pilotUsage)).find((row) => row.tenantId === a)?.usedMinutes).toBe(42n);
      await rejects(client, '23514', 'UPDATE pilot_usage SET used_minutes=-1 WHERE tenant_id=$1', [a]);
      await data.call(a, { aiState: 'ADMITTED' });
      await expect(data.call(a, { aiState: 'END_UNCONFIRMED' })).rejects.toMatchObject({ cause: { code: '23505' } });
      await data.call(b, { aiState: 'ADMITTED' });
      const ended = await data.call(a);
      await rejects(client, '23514', 'UPDATE call_sessions SET charged_minutes=0 WHERE call_id=$1', [ended]);
      await rejects(client, '23514', "UPDATE call_sessions SET usage_state='SETTLED',charged_minutes=0 WHERE call_id=$1", [ended]);
      await client.query("UPDATE call_sessions SET usage_state='SETTLED',ai_presence='NOT_CONNECTED',charged_minutes=0 WHERE call_id=$1", [ended]);
      await rejects(client, '23514', 'UPDATE call_sessions SET charged_minutes=1 WHERE call_id=$1', [ended]);
      await rejects(client, '23514', "UPDATE call_sessions SET ai_start_hour='2026-11-01T12:01:00Z' WHERE call_id=$1", [ended]);
      await rejects(client, '23514', "UPDATE call_sessions SET expires_at=expires_at+interval '1 second' WHERE call_id=$1", [ended]);
    });
  });

  it('enforces one primary claim, one booking SMS, own-tenant/own-call FKs and original expiry', async () => {
    await withSchema(async (client, data) => {
      const a = await data.tenant();
      const b = await data.tenant();
      const call = await data.call(a);
      const other = await data.call(a);
      await data.operation(a, call, { status: 'FAILED', ownerToken: null });
      const booking = await data.operation(a, call);
      await expect(data.operation(a, call, { kind: 'RELAY_SMS', calendarRef: null, externalRef: null }))
        .rejects.toMatchObject({ cause: { code: '23505' } });
      await expect(data.operation(b, call)).rejects.toMatchObject({ cause: { code: '23503' } });
      await client.query("UPDATE call_sessions SET handling_state='IN_PROGRESS',primary_operation_id=$1,primary_operation_kind='BOOKING' WHERE call_id=$2", [booking, call]);
      await rejects(client, '23503', "UPDATE call_sessions SET handling_state='IN_PROGRESS',primary_operation_id=$1,primary_operation_kind='BOOKING' WHERE call_id=$2", [booking, other]);
      await expect(data.operation(a, other, { expiresAt: new Date(expiry.getTime() - 1000) })).rejects.toMatchObject({ cause: { code: '23503' } });
      const child = { kind: 'BOOKING_SMS', calendarRef: null, externalRef: null, parentOperationId: booking, parentKind: 'BOOKING' };
      await expect(data.operation(a, other, child)).rejects.toMatchObject({ cause: { code: '23503' } });
      await data.operation(a, call, child);
      await expect(data.operation(a, call, child)).rejects.toMatchObject({ cause: { code: '23505' } });
      await rejects(client, '23503', 'DELETE FROM operations WHERE operation_id=$1', [booking]);
    });
  });

  it('rejects false completion, wrong result matrix, second Calendar insert and malformed recovery evidence', async () => {
    await withSchema(async (client, data) => {
      const tenant = await data.tenant();
      const call = await data.call(tenant);
      const booking = await data.operation(tenant, call);
      for (const assignment of ["status='COMPLETED',result_code='BOOKED'", "status='UNCERTAIN',result_code='BOOKED'",
        "dispatch_state='AUTHORIZED',dispatch_attempt=2", "external_ref='INVALID'", "status='FAILED',result_code='ACCEPTED_BY_PROVIDER'"]) {
        await rejects(client, '23514', `UPDATE operations SET ${assignment} WHERE operation_id=$1`, [booking]);
      }
      await client.query("UPDATE operations SET status='UNCERTAIN',dispatch_state='AUTHORIZED',dispatch_attempt=1,result_code='PENDING_VERIFICATION' WHERE operation_id=$1", [booking]);
      await client.query("UPDATE booking_gates SET state='RECOVERY_REQUIRED',owner_version=1,call_id=$1,operation_id=$2,operation_kind='BOOKING',operation_expires_at=$3,recovery_alert_recorded=true WHERE tenant_id=$4", [call, booking, expiry, tenant]);
      await rejects(client, '23514', "UPDATE booking_gates SET state='IDLE' WHERE tenant_id=$1", [tenant]);
      await rejects(client, '23514', "UPDATE booking_gates SET operation_kind=NULL WHERE tenant_id=$1", [tenant]);
      await client.query("UPDATE booking_gates SET call_id=NULL,operation_id=NULL,operation_kind=NULL,operation_expires_at=NULL WHERE tenant_id=$1", [tenant]);
      // Minimal recovery remains; config mode changes do not reset it.
      await client.query("UPDATE tenant_config SET mode='CALENDAR' WHERE tenant_id=$1", [tenant]);
      expect((await client.query('SELECT state,recovery_alert_recorded FROM booking_gates WHERE tenant_id=$1', [tenant])).rows)
        .toEqual([{ state: 'RECOVERY_REQUIRED', recovery_alert_recorded: true }]);
      const check = { tenantId: tenant, checkId: randomUUID(), gateVersion: 1n, operationOwnerVersion: 0n,
        callId: call, operationId: booking, operationExpiresAt: expiry, observation: 'NOT_FOUND', evidenceSource: 'EVENT_READ',
        checkedAt: first, validUntil: new Date(first.getTime() + 300_000) };
      await data.db.insert(schema.bookingRecoveryChecks).values(check);
      await rejects(client, '23514', "UPDATE booking_recovery_checks SET evidence_source='DISPATCH_REVOKED' WHERE tenant_id=$1", [tenant]);
      await rejects(client, '23514', "UPDATE booking_recovery_checks SET valid_until=checked_at+interval '301 seconds' WHERE tenant_id=$1", [tenant]);
    });
  });

  it('enforces coarse finite audit, fixed cipher sizes, nonce uniqueness and detach before delete', async () => {
    await withSchema(async (client, data) => {
      const tenant = await data.tenant();
      const other = await data.tenant();
      const auditId = randomUUID();
      const audit = { auditId, tenantId: tenant, hourStart: first, expiresAt: auditExpiry, formatVersion: 1,
        keyId: 'fixture', nonce: randomBytes(12), ciphertext: randomBytes(6), authTag: randomBytes(16) };
      await data.db.insert(schema.auditLogs).values(audit);
      const decoded = (await data.db.select().from(schema.auditLogs))[0]!;
      expect(decoded.nonce).toEqual(audit.nonce);
      expect(decoded.revision).toBe(0n);
      await expect(data.db.insert(schema.auditLogs).values({ ...audit, auditId: randomUUID() })).rejects.toMatchObject({ cause: { code: '23505' } });
      for (const assignment of ["hour_start=hour_start+interval '1 minute'", "expires_at=expires_at+interval '1 second'",
        "hour_start='infinity'", "ciphertext='\\x00'::bytea", "nonce='\\x00'::bytea", "auth_tag='\\x00'::bytea", 'revision=-1', 'format_version=2']) {
        await rejects(client, '23514', `UPDATE audit_logs SET ${assignment} WHERE audit_id=$1`, [auditId]);
      }
      const call = await data.call(tenant, { aiPresence: 'CONNECTED', aiStartHour: first, auditState: 'LINKED', auditId });
      await expect(data.call(tenant, { auditState: 'LINKED', auditId })).rejects.toMatchObject({ cause: { code: '23505' } });
      await expect(data.call(other, { auditState: 'LINKED', auditId })).rejects.toMatchObject({ cause: { code: '23503' } });
      await rejects(client, '23503', 'DELETE FROM audit_logs WHERE audit_id=$1', [auditId]);
      await client.query("UPDATE call_sessions SET audit_state='DETACHED',audit_id=NULL WHERE call_id=$1", [call]);
      await client.query('DELETE FROM audit_logs WHERE audit_id=$1', [auditId]);
      await data.db.insert(schema.auditKeyBudgets).values({ keyId: 'fixture' });
      await rejects(client, '23514', "UPDATE audit_key_budgets SET reserved_encryptions=16777217 WHERE key_id='fixture'");
    });
  });

  it('limits service records/alerts/create-key tombstones to explicit shape and original TTL', async () => {
    await withSchema(async (client, data) => {
      const tenant = await data.tenant();
      const actionId = randomUUID();
      await data.db.insert(schema.adminActions).values({ actionId, tenantId: tenant, actor: 'ADMIN', action: 'TENANT_CREATED', occurredAt: first, expiresAt: expiry });
      await rejects(client, '23514', "UPDATE admin_actions SET action='UNKNOWN' WHERE action_id=$1", [actionId]);
      await rejects(client, '23514', "UPDATE admin_actions SET expires_at=expires_at+interval '1 second' WHERE action_id=$1", [actionId]);
      const digest = randomBytes(32);
      await data.db.insert(schema.tenantCreateKeys).values({ keyDigest: digest, tenantId: tenant, state: 'CREATED', firstSeenAt: first, expiresAt: expiry });
      await rejects(client, '23514', "UPDATE tenant_create_keys SET state='RETIRED' WHERE key_digest=$1", [digest]);
      await client.query("UPDATE tenant_create_keys SET state='RETIRED',tenant_id=NULL WHERE key_digest=$1", [digest]);
      const alertId = randomUUID();
      await data.db.insert(schema.technicalAlerts).values({ alertId, tenantId: tenant, category: 'SMS_FAILURE', code: 'SMS_OUTCOME_UNKNOWN', requiresReview: true, firstSeenAt: first, expiresAt: expiry });
      await rejects(client, '23514', "UPDATE technical_alerts SET state='UNKNOWN' WHERE alert_id=$1", [alertId]);
      await rejects(client, '23514', "UPDATE technical_alerts SET requires_review=false WHERE alert_id=$1", [alertId]);
      await rejects(client, '23514', "UPDATE technical_alerts SET expires_at=expires_at+interval '1 second' WHERE alert_id=$1", [alertId]);
      await client.query("UPDATE technical_alerts SET state='AUTHORIZED',owner_token=$1 WHERE alert_id=$2", [randomUUID(), alertId]);
      await client.query("UPDATE technical_alerts SET state='UNKNOWN' WHERE alert_id=$1", [alertId]);
    });
  });
});
