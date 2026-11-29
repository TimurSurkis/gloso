import { randomBytes, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import * as schema from '../../src/infrastructure/database/schema.js';
import { withTemporaryPostgres } from './temporary-postgres.js';

const day = 86_400_000;
export async function withRetentionDatabase(run: (client: Client, data: ReturnType<typeof retentionFixtures>, connect: () => Promise<Client>) => Promise<void>) {
  await withTemporaryPostgres(async (fixture) => {
    const client = await fixture.connect();
    await runMigrations(client);
    const row = (await client.query<{ time: Date }>('SELECT clock_timestamp() AS time')).rows[0]!;
    await run(client, retentionFixtures(client, row.time), () => fixture.connect());
  });
}

export function retentionFixtures(client: Client, now: Date) {
  const db = drizzle(client, { logger: false });
  const at = (days: number) => new Date(now.getTime() + days * day);
  return {
    db, now, at,
    async tenant(fields: Partial<typeof schema.tenantConfig.$inferInsert> = {}) {
      const id = randomUUID();
      await db.insert(schema.tenants).values({ id });
      await db.insert(schema.tenantConfig).values({ tenantId: id, displayName: 'Fixture workshop', mode: 'CALENDAR',
        schedule: { schema_version: 1, weekly: {}, exceptions: [] }, createdAt: at(-40), updatedAt: at(-40), ...fields });
      await db.insert(schema.pilotUsage).values({ tenantId: id, usedMinutes: 42n, expiryAlertRecorded: true, minutesAlertRecorded: true });
      await db.insert(schema.callGates).values({ tenantId: id, ownerVersion: 3n });
      await db.insert(schema.bookingGates).values({ tenantId: id, ownerVersion: 7n });
      return id;
    },
    async call(tenantId: string, fields: Partial<typeof schema.callSessions.$inferInsert> = {}) {
      const callId = randomUUID();
      await db.insert(schema.callSessions).values({ tenantId, callId, providerProfileRef: 'fixture', admissionKey: randomBytes(32),
        idempotencyKeyId: 'fixture', aiState: 'ADMITTED', usageState: 'PENDING', firstSeenAt: at(-8), expiresAt: at(-1), ...fields });
      return callId;
    },
    async audit(tenantId: string, days: number) {
      const auditId = randomUUID();
      const hourStart = new Date(Math.floor(at(days).getTime() / 3_600_000) * 3_600_000);
      await db.insert(schema.auditLogs).values({ auditId, tenantId, hourStart, expiresAt: new Date(hourStart.getTime() + 30 * day),
        formatVersion: 1, keyId: 'fixture', nonce: randomBytes(12), ciphertext: randomBytes(6), authTag: randomBytes(16) });
      return auditId;
    },
    async operation(tenantId: string, callId: string, fields: Partial<typeof schema.operations.$inferInsert> = {}) {
      const operationId = randomUUID();
      await db.insert(schema.operations).values({ tenantId, callId, operationId, kind: 'BOOKING', operationKey: randomBytes(32),
        providerProfileRef: 'fixture', calendarRef: 'fixture-calendar', externalRef: 'gloso12345',
        status: 'UNCERTAIN', dispatchState: 'AUTHORIZED', dispatchAttempt: 1,
        firstSeenAt: at(-8), expiresAt: at(-1), ...fields });
      return operationId;
    },
    async key(tenantId: string | null, expired: boolean) {
      const keyDigest = randomBytes(32);
      await db.insert(schema.tenantCreateKeys).values({ keyDigest, tenantId, state: tenantId === null ? 'RETIRED' : 'CREATED',
        firstSeenAt: at(expired ? -8 : -1), expiresAt: at(expired ? -1 : 6) });
      return keyDigest;
    },
    async alert(tenantId: string, expired: boolean) {
      const alertId = randomUUID();
      await db.insert(schema.technicalAlerts).values({ alertId, tenantId, category: 'SMS_FAILURE', code: 'SMS_NOT_SENT',
        requiresReview: true, firstSeenAt: at(expired ? -8 : -1), expiresAt: at(expired ? -1 : 6) });
      return alertId;
    },
  };
}
