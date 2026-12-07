import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PgCallAdmissionRepository } from '../../src/infrastructure/database/call-admission-repository.js';
import { PgTenantStatusRepository } from '../../src/infrastructure/database/tenant-status-repository.js';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { PolishHolidayCalendar } from '../../src/infrastructure/polish-holidays.js';
import { AdmitCall } from '../../src/modules/calls/application/admit-call.js';
import type { LocalAdmissionReadiness } from '../../src/modules/access/application/tenant-status.js';
import * as schema from '../../src/infrastructure/database/schema.js';
import { withTemporaryPostgres } from './temporary-postgres.js';
import type { TemporaryDatabase } from './temporary-postgres.js';
import { keyringConfig } from './keyring.js';
import type { Pool } from 'pg';

const ready: LocalAdmissionReadiness = { checkAdmission: async () => ({ status: 'READY' }) };

export function fixtureAdmit(pool: Pool, repository: PgCallAdmissionRepository, readiness = ready) {
  return new AdmitCall(new PgTenantStatusRepository(pool), repository, readiness, new PolishHolidayCalendar());
}

export interface AdmissionTenantOptions {
  mode?: 'CALENDAR' | 'RELAY';
  complete?: boolean;
  pilot?: 'ACTIVE' | 'NOT_ACTIVATED' | 'EXPIRED';
  usedMinutes?: number;
  usageRecoveryRequired?: boolean;
  admissionPaused?: boolean;
  lifecycle?: 'CONFIGURED' | 'OFFBOARDING';
  bookingRecovery?: boolean;
  unsettled?: boolean;
}

export async function withAdmissionFixture(run: (data: Awaited<ReturnType<typeof admissionFixture>>) => Promise<void>) {
  await withTemporaryPostgres(async (fixture) => { await run(await admissionFixture(fixture)); });
}

async function admissionFixture(fixture: TemporaryDatabase) {
  const client = await fixture.connect(); await runMigrations(client);
  const pool = fixture.createPool();
  const config = keyringConfig(); const keys = KeyringSnapshot.parse(JSON.stringify(config));
  const repository = new PgCallAdmissionRepository(pool, keys);
  const admit = fixtureAdmit(pool, repository);
  const db = drizzle(client, { logger: false });
  const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  let seq = 0;

  async function makeTenant(options: AdmissionTenantOptions = {}): Promise<string> {
    seq += 1; const n = seq; const tenantId = randomUUID();
    const mode = options.mode ?? 'RELAY';
    const complete = options.complete ?? true;
    const offboarding = options.lifecycle === 'OFFBOARDING';
    const offboardedAt = offboarding ? now : null;
    const eraseAfter = offboarding ? new Date(now.getTime() + 336 * 3_600_000) : null;
    await db.insert(schema.tenants).values({ id: tenantId });
    await db.insert(schema.tenantConfig).values({
      tenantId, displayName: `Fixture workshop ${n}`, mode, admissionPaused: options.admissionPaused ?? false,
      voicePhone: `+1500555${String(n).padStart(4, '0')}`, voiceProfileRef: 'mock',
      agentRef: `fixture-agent-${n}`, agentProfileRef: 'mock',
      calendarRef: mode === 'CALENDAR' && complete ? `fixture-calendar-${n}@example.invalid` : null,
      calendarProfileRef: mode === 'CALENDAR' && complete ? 'mock' : null,
      employeePhone: complete ? '+15005550099' : null, smsProfileRef: complete ? 'mock' : null,
      maxAiSeconds: 180, schedule: { schema_version: 1,
        weekly: { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] }, exceptions: [] },
      lifecycle: offboarding ? 'OFFBOARDING' : 'CONFIGURED', offboardedAt, eraseAfter,
      createdAt: now, updatedAt: now,
    });
    const pilot = options.pilot ?? 'ACTIVE';
    await db.insert(schema.pilotUsage).values({ tenantId,
      activatedAt: pilot === 'NOT_ACTIVATED' ? null : new Date(now.getTime() - (pilot === 'EXPIRED' ? 172_800_000 : 86_400_000)),
      endsAt: pilot === 'NOT_ACTIVATED' ? null : new Date(now.getTime() + (pilot === 'EXPIRED' ? -86_400_000 : 13 * 86_400_000)),
      usedMinutes: BigInt(options.usedMinutes ?? 0), usageRecoveryRequired: options.usageRecoveryRequired ?? false });
    await db.insert(schema.callGates).values({ tenantId });
    await db.insert(schema.bookingGates).values({ tenantId, state: options.bookingRecovery ? 'RECOVERY_REQUIRED' : 'IDLE' });
    if (options.unsettled) {
      await db.insert(schema.callSessions).values({ callId: randomUUID(), tenantId, providerProfileRef: 'fixture',
        admissionKey: Buffer.alloc(32, n % 255), idempotencyKeyId: 'current', aiState: 'ENDED', aiPresence: 'UNKNOWN',
        usageState: 'PENDING', handlingState: 'OPEN', firstSeenAt: new Date(now.getTime() - 300_000),
        expiresAt: new Date(now.getTime() + 6 * 86_400_000) });
    }
    return tenantId;
  }

  function identity(tenantId: string, incoming = randomUUID()) {
    return { tenantId, providerProfileRef: 'fixture', providerIncomingIdentity: incoming };
  }

  return { fixture, client, pool, db, config, keys, repository, admit, now, makeTenant, identity,
    async session(callId: string) {
      return (await client.query('SELECT * FROM call_sessions WHERE call_id=$1', [callId])).rows[0];
    },
    async sessions(tenantId: string) {
      return (await client.query('SELECT * FROM call_sessions WHERE tenant_id=$1 ORDER BY first_seen_at,call_id', [tenantId])).rows;
    },
    async gate(tenantId: string) {
      return (await client.query('SELECT * FROM call_gates WHERE tenant_id=$1', [tenantId])).rows[0];
    },
    async alerts(tenantId: string) {
      return (await client.query('SELECT * FROM technical_alerts WHERE tenant_id=$1 ORDER BY first_seen_at,alert_id', [tenantId])).rows;
    },
    withKeys(next: KeyringSnapshot) {
      return new PgCallAdmissionRepository(pool, next);
    },
    withAdmit(nextRepository: PgCallAdmissionRepository, readiness: LocalAdmissionReadiness = ready) {
      return fixtureAdmit(pool, nextRepository, readiness);
    },
  };
}
