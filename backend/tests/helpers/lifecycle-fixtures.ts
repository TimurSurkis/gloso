import { randomBytes, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { AuditBudgetStore, registerAuditKey } from '../../src/infrastructure/database/audit-budget.js';
import { PgCallLifecycleRepository } from '../../src/infrastructure/database/call-lifecycle-repository.js';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { ApplyAiFacts } from '../../src/modules/calls/application/apply-ai-facts.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import * as schema from '../../src/infrastructure/database/schema.js';
import { withTemporaryPostgres } from './temporary-postgres.js';
import { keyringConfig } from './keyring.js';

export async function withLifecycleFixture(run: (data: Awaited<ReturnType<typeof lifecycleFixture>>) => Promise<void>) {
  await withTemporaryPostgres(async (fixture) => { await run(await lifecycleFixture(fixture)); });
}

async function lifecycleFixture(fixture: import('./temporary-postgres.js').TemporaryDatabase) {
  const client = await fixture.connect(); await runMigrations(client); await registerAuditKey(client, 'current');
  const config = keyringConfig(); const keys = KeyringSnapshot.parse(JSON.stringify(config));
  const codec = new AesGcmAuditCodec(keys);
  const permit = await new AuditBudgetStore(fixture.createPool()).reserve('current', 256);
  const pool = fixture.createPool();
  const useCase = new ApplyAiFacts(new PgCallLifecycleRepository(pool, codec));
  const db = drizzle(client, { logger: false });
  const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  const start = new Date(now.getTime() - 181_000); const end = new Date(now.getTime() - 1_000);
  const identity = { tenantId: randomUUID(), callId: randomUUID() };
  const expiresAt = new Date(now.getTime() + 6 * 86_400_000);
  await db.insert(schema.tenants).values({ id: identity.tenantId });
  await db.insert(schema.tenantConfig).values({ tenantId: identity.tenantId, displayName: 'Fixture workshop', mode: 'RELAY',
    schedule: { schema_version: 1, weekly: {}, exceptions: [] }, createdAt: now, updatedAt: now });
  await db.insert(schema.pilotUsage).values({ tenantId: identity.tenantId, usedMinutes: 39n,
    activatedAt: new Date(now.getTime() - 86_400_000), endsAt: new Date(now.getTime() + 13 * 86_400_000) });
  await db.insert(schema.callSessions).values({ ...identity, providerProfileRef: 'fixture', admissionKey: randomBytes(32), idempotencyKeyId: 'current',
    aiState: 'ADMITTED', usageState: 'PENDING', firstSeenAt: new Date(now.getTime() - 300_000), expiresAt });
  await db.insert(schema.callGates).values({ tenantId: identity.tenantId, state: 'BUSY', callId: identity.callId, ownerVersion: 1n, leaseUntil: now });
  await db.insert(schema.bookingGates).values({ tenantId: identity.tenantId });
  return { fixture, client, db, config, keys, codec, permit, pool, useCase, now, start, end, identity, expiresAt,
    connected: () => ({ type: 'CONNECTED', startedAt: start }),
    final: (seconds: number | null = 180, endedAt: Date | null = end) => ({ type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt, aiSeconds: seconds }),
    apply: (evidence: unknown) => useCase.execute(identity, evidence, permit),
    async session() { return (await db.select().from(schema.callSessions).where(eq(schema.callSessions.callId, identity.callId)))[0]!; },
    async audit() {
      const row = (await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.tenantId, identity.tenantId)))[0]!;
      const time = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
      return { row, payload: codec.decrypt(row, time) };
    },
  };
}
