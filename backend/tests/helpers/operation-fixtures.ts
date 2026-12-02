import { randomBytes, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { AuditBudgetStore, registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { PgCallOperationRepository } from '../../src/infrastructure/database/call-operation-repository.js';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { AuthorizeOperation, ClaimOperation, FinalizeOperation } from '../../src/modules/calls/application/manage-operation.js';
import * as schema from '../../src/infrastructure/database/schema.js';
import { withTemporaryPostgres } from './temporary-postgres.js';
import type { TemporaryDatabase } from './temporary-postgres.js';
import { keyringConfig } from './keyring.js';

export interface OperationTenantOptions {
  mode?: 'CALENDAR' | 'RELAY';
  aiState?: 'ADMITTED' | 'ACTIVE';
  lifecycle?: 'CONFIGURED' | 'OFFBOARDING';
  bookingGate?: 'IDLE' | 'RECOVERY_REQUIRED';
  expired?: boolean;
  serviceEnabled?: boolean;
  serviceDuration?: number;
  configVersion?: bigint;
  schedule?: unknown;
  minimumLeadMinutes?: number;
  horizonDays?: number;
  slotStepMinutes?: number;
  bufferMinutes?: number;
  closeOnPublicHolidays?: boolean;
}

export async function withOperationFixture(run: (data: Awaited<ReturnType<typeof operationFixture>>) => Promise<void>) {
  await withTemporaryPostgres(async (fixture) => { await run(await operationFixture(fixture)); });
}

async function operationFixture(fixture: TemporaryDatabase) {
  const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
  const config = keyringConfig(); const keys = KeyringSnapshot.parse(JSON.stringify(config));
  const codec = new AesGcmAuditCodec(keys);
  const pool = fixture.createPool();
  const permit = await new AuditBudgetStore(pool).reserve('current', 64);
  const repository = new PgCallOperationRepository(pool, keys, codec);
  const claim = new ClaimOperation(repository);
  const authorize = new AuthorizeOperation(repository);
  const finalize = new FinalizeOperation(repository);
  const db = drizzle(client, { logger: false });
  const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  let seq = 0;

  async function makeTenant(options: OperationTenantOptions = {}) {
    seq += 1; const n = seq;
    const tenantId = randomUUID(); const callId = randomUUID(); const serviceId = randomUUID();
    const configVersion = options.configVersion ?? 7n;
    const mode = options.mode ?? 'CALENDAR';
    const offboarding = options.lifecycle === 'OFFBOARDING';
    const expiresAt = options.expired ? new Date(now.getTime() - 3_600_000) : new Date(now.getTime() + 6 * 86_400_000);
    const startHour = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 - 3_600_000);
    const auditId = randomUUID();
    const encrypted = codec.encrypt({ auditId, tenantId, hourStart: startHour,
      expiresAt: new Date(startHour.getTime() + 720 * 3_600_000), revision: 0n },
      { chargedMinutes: null, outcome: null }, permit, now);

    await db.insert(schema.tenants).values({ id: tenantId });
    await db.insert(schema.tenantConfig).values({ tenantId, displayName: `Operation workshop ${n}`, mode,
      configVersion, admissionPaused: false, voicePhone: `+1500555${String(n).padStart(4, '0')}`, voiceProfileRef: 'mock',
      agentRef: `operation-agent-${n}`, agentProfileRef: 'mock',
      calendarRef: mode === 'CALENDAR' ? `operation-calendar-${n}@example.invalid` : null,
      calendarProfileRef: mode === 'CALENDAR' ? 'mock' : null,
      employeePhone: '+15005550099', smsProfileRef: 'mock', maxAiSeconds: 180,
      minimumLeadMinutes: options.minimumLeadMinutes ?? 60, horizonDays: options.horizonDays ?? 14,
      slotStepMinutes: options.slotStepMinutes ?? 30, bufferMinutes: options.bufferMinutes ?? 0,
      closeOnPublicHolidays: options.closeOnPublicHolidays ?? true,
      schedule: options.schedule ?? { schema_version: 1,
        weekly: { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] }, exceptions: [] },
      lifecycle: offboarding ? 'OFFBOARDING' : 'CONFIGURED',
      offboardedAt: offboarding ? now : null, eraseAfter: offboarding ? new Date(now.getTime() + 336 * 3_600_000) : null,
      createdAt: now, updatedAt: now });
    await db.insert(schema.services).values({ id: serviceId, tenantId, name: 'Fixture service',
      durationMinutes: options.serviceDuration ?? 60, enabled: options.serviceEnabled ?? true });
    await db.insert(schema.pilotUsage).values({ tenantId, usedMinutes: 3n,
      activatedAt: new Date(now.getTime() - 86_400_000), endsAt: new Date(now.getTime() + 13 * 86_400_000) });
    await db.insert(schema.auditLogs).values({ auditId, tenantId, hourStart: startHour,
      expiresAt: new Date(startHour.getTime() + 720 * 3_600_000), formatVersion: encrypted.formatVersion,
      keyId: encrypted.keyId, revision: encrypted.revision, nonce: Buffer.from(encrypted.nonce),
      ciphertext: Buffer.from(encrypted.ciphertext), authTag: Buffer.from(encrypted.authTag) });
    await db.insert(schema.callSessions).values({ callId, tenantId, providerProfileRef: 'fixture',
      admissionKey: randomBytes(32), idempotencyKeyId: 'current',
      aiState: options.aiState ?? 'ACTIVE', aiPresence: 'CONNECTED', usageState: 'PENDING',
      handlingState: 'OPEN', aiStartHour: startHour, auditState: 'LINKED', auditId,
      firstSeenAt: options.expired ? new Date(now.getTime() - 7 * 86_400_000) : new Date(now.getTime() - 600_000),
      expiresAt });
    await db.insert(schema.callGates).values({ tenantId, state: 'BUSY', callId, ownerVersion: 1n });
    await db.insert(schema.bookingGates).values({ tenantId, state: options.bookingGate ?? 'IDLE' });
    const base = Math.ceil(now.getTime() / 60_000) * 60_000;
    return { tenantId, callId, serviceId, configVersion: configVersion.toString(),
      startAt: new Date(base + 2 * 3_600_000), endAt: new Date(base + 3 * 3_600_000) };
  }

  return { fixture, client, pool, db, config, keys, codec, permit, repository, claim, authorize, finalize, now,
    makeTenant,
    booking(tenant: Awaited<ReturnType<typeof makeTenant>>, overrides: Partial<{ startAt: Date; endAt: Date;
      serviceId: string; configVersion: string }> = {}) {
      return { kind: 'BOOKING' as const, serviceId: overrides.serviceId ?? tenant.serviceId,
        startAt: overrides.startAt ?? tenant.startAt, endAt: overrides.endAt ?? tenant.endAt,
        configVersion: overrides.configVersion ?? tenant.configVersion };
    },
    context(tenant: { tenantId: string; callId: string }) { return { tenantId: tenant.tenantId, callId: tenant.callId }; },
    async session(tenant: { tenantId: string; callId: string }) {
      return (await client.query('SELECT * FROM call_sessions WHERE tenant_id=$1 AND call_id=$2',
        [tenant.tenantId, tenant.callId])).rows[0];
    },
    async operations(tenant: { tenantId: string }) {
      return (await client.query('SELECT * FROM operations WHERE tenant_id=$1 ORDER BY operation_id',
        [tenant.tenantId])).rows;
    },
    async operation(operationId: string) {
      return (await client.query('SELECT * FROM operations WHERE operation_id=$1', [operationId])).rows[0];
    },
    async bookingGate(tenantId: string) {
      return (await client.query('SELECT * FROM booking_gates WHERE tenant_id=$1', [tenantId])).rows[0];
    },
    async alerts(tenantId: string) {
      return (await client.query('SELECT * FROM technical_alerts WHERE tenant_id=$1 ORDER BY first_seen_at,alert_id',
        [tenantId])).rows;
    },
    async audit(tenantId: string) {
      const row = (await client.query('SELECT * FROM audit_logs WHERE tenant_id=$1', [tenantId])).rows[0];
      if (row === undefined) return null;
      const time = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
      return { row, payload: codec.decrypt({ auditId: row.audit_id, tenantId: row.tenant_id,
        hourStart: row.hour_start, expiresAt: row.expires_at, formatVersion: row.format_version, keyId: row.key_id,
        revision: BigInt(row.revision), nonce: row.nonce, ciphertext: row.ciphertext, authTag: row.auth_tag }, time) };
    },
  };
}
