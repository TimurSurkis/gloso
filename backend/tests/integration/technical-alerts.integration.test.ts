import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { PgTechnicalAlertRepository } from '../../src/infrastructure/database/technical-alert-repository.js';
import { DispatchTechnicalAlerts } from '../../src/modules/notifications/application/dispatch-technical-alerts.js';
import { TelegramTechnicalAlertPort, renderTechnicalAlert }
  from '../../src/infrastructure/telegram-technical-alert-port.js';
import type { TechnicalAlertPayload } from '../../src/modules/notifications/domain/technical-alert.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';
import { adminHttpProcess } from '../helpers/admin-http-process.js';
import { scanPilotAlerts } from '../../src/infrastructure/database/pilot-alerts.js';

/**
 * R-06 §6 on real PostgreSQL + external mock Telegram: one logical signal is
 * authorized under the tenant lock, sent outside SQL exactly once, and CASed
 * to ACCEPTED/REJECTED/UNKNOWN. No second send, no durable queue, no PII.
 */

const token = '123456:TEST_TOKEN_VALUE';
const chatId = '-100123';

async function startProvider(): Promise<{ server: Server; base: string }> {
  const server = createMockProviderServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function control(base: string, path: string, body: unknown = {}): Promise<void> {
  await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body) });
}

async function telegram(base: string): Promise<{ attempts: number; sends: { text: string }[]; holding: boolean }> {
  return await (await fetch(`${base}/__mock__/telegram-state`)).json() as
    { attempts: number; sends: { text: string }[]; holding: boolean };
}

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await condition()) return;
    await delay(20);
  }
  throw new Error('TEST_TELEGRAM_STATE_TIMEOUT');
}

type Fixture = Parameters<Parameters<typeof withOperationFixture>[0]>[0];

async function insertAlert(d: Fixture, tenantId: string, options: {
  category?: string; code?: string; requiresReview?: boolean; firstOffsetMs?: number; expiresOffsetMs?: number;
} = {}): Promise<string> {
  const alertId = randomUUID();
  await d.client.query(`INSERT INTO technical_alerts
    (alert_id,tenant_id,category,code,requires_review,first_seen_at,expires_at)
    VALUES ($1,$2,$3,$4,$5,clock_timestamp()+($6::int * interval '1 millisecond'),
      clock_timestamp()+($7::int * interval '1 millisecond'))`,
  [alertId, tenantId, options.category ?? 'SMS_FAILURE', options.code ?? 'SMS_REJECTED',
    options.requiresReview ?? true, options.firstOffsetMs ?? 0, options.expiresOffsetMs ?? 3_600_000]);
  return alertId;
}

async function alertRow(d: Fixture, alertId: string): Promise<Record<string, unknown>> {
  return (await d.client.query('SELECT * FROM technical_alerts WHERE alert_id=$1', [alertId])).rows[0];
}

function dispatcher(pool: Fixture['pool'], base: string): DispatchTechnicalAlerts {
  return new DispatchTechnicalAlerts(new PgTechnicalAlertRepository(pool),
    new TelegramTechnicalAlertPort(base, token, chatId));
}

describe('R-06 Telegram delivery worker', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    servers.length = 0;
  });

  it('records each pilot transition once across concurrent scans and alert expiry', async () => {
    await withOperationFixture(async (d) => {
      const { tenantId } = await d.makeTenant();
      await d.client.query(`UPDATE pilot_usage SET activated_at=clock_timestamp()-interval '16 days',
        ends_at=clock_timestamp()-interval '2 days', used_minutes=minutes_limit WHERE tenant_id=$1`, [tenantId]);
      await Promise.all([scanPilotAlerts(d.pool), scanPilotAlerts(d.fixture.createPool())]);
      expect((await d.alerts(tenantId)).map((row) => row.category).sort())
        .toEqual(['PILOT_EXPIRED', 'PILOT_MINUTES_EXHAUSTED']);

      await d.client.query(`UPDATE technical_alerts SET first_seen_at=clock_timestamp()-interval '8 days',
        expires_at=clock_timestamp()-interval '2 days' WHERE tenant_id=$1`, [tenantId]);
      await d.client.query(`DELETE FROM technical_alerts WHERE expires_at<=clock_timestamp() AND tenant_id=$1`, [tenantId]);
      await scanPilotAlerts(d.pool);
      expect(await d.alerts(tenantId)).toEqual([]);
    });
  });

  it('sends one safe signal, then never resends an ACCEPTED alert', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider(); servers.push(server);
      const t = await d.makeTenant();
      const alertId = await insertAlert(d, t.tenantId);
      const dispatch = dispatcher(d.pool, base);

      expect(await dispatch.runOnce()).toEqual({ sent: 1, skipped: 0, failed: 0 });
      const sent = await telegram(base);
      expect(sent.attempts).toBe(1);
      expect(sent.sends).toHaveLength(1);
      const expected: TechnicalAlertPayload = { tenantId: t.tenantId, category: 'SMS_FAILURE',
        code: 'SMS_REJECTED', requiresReview: true };
      expect(sent.sends[0]).toEqual({ text: renderTechnicalAlert(expected) });
      expect(JSON.stringify(sent.sends[0])).not.toContain('+48');
      expect(await alertRow(d, alertId)).toMatchObject({ state: 'ACCEPTED' });
      expect((await alertRow(d, alertId)).owner_token).toEqual(expect.any(String));

      expect(await dispatch.runOnce()).toEqual({ sent: 0, skipped: 0, failed: 0 });
      expect((await telegram(base)).attempts).toBe(1);
    });
  });

  it('records REJECTED and UNKNOWN as terminal without automatic retry', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider(); servers.push(server);
      const rejectedTenant = await d.makeTenant();
      const rejected = await insertAlert(d, rejectedTenant.tenantId);
      await control(base, '/__mock__/next-telegram', { outcome: 'REJECTED' });
      expect(await dispatcher(d.pool, base).runOnce()).toEqual({ sent: 0, skipped: 0, failed: 1 });
      expect(await alertRow(d, rejected)).toMatchObject({ state: 'REJECTED' });

      const unknownTenant = await d.makeTenant();
      const unknown = await insertAlert(d, unknownTenant.tenantId);
      await control(base, '/__mock__/next-telegram', { outcome: 'UNKNOWN' });
      expect(await dispatcher(d.pool, base).runOnce()).toEqual({ sent: 0, skipped: 0, failed: 1 });
      expect(await alertRow(d, unknown)).toMatchObject({ state: 'UNKNOWN' });

      expect((await telegram(base)).attempts).toBe(2);
      expect(await dispatcher(d.pool, base).runOnce()).toEqual({ sent: 0, skipped: 0, failed: 0 });
      expect((await telegram(base)).attempts).toBe(2);
    });
  });

  it('leaves the second alert READY under the per-tenant rate limit', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider(); servers.push(server);
      const t = await d.makeTenant();
      const first = await insertAlert(d, t.tenantId);
      const second = await insertAlert(d, t.tenantId);
      const dispatch = dispatcher(d.pool, base);

      expect(await dispatch.runOnce()).toEqual({ sent: 1, skipped: 1, failed: 0 });
      expect((await telegram(base)).attempts).toBe(1);
      const states = [await alertRow(d, first), await alertRow(d, second)].map((row) => row.state).sort();
      expect(states).toEqual(['ACCEPTED', 'READY']);

      // A fresh process has a fresh local limiter; the READY row is still there.
      expect(await dispatcher(d.pool, base).runOnce()).toEqual({ sent: 1, skipped: 0, failed: 0 });
      expect((await telegram(base)).attempts).toBe(2);
      expect((await alertRow(d, first)).state).toBe('ACCEPTED');
      expect((await alertRow(d, second)).state).toBe('ACCEPTED');
    });
  });

  it('concurrent recovery preserves the original owner token and expiry and skips expired rows', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant();
      const alertId = await insertAlert(d, t.tenantId);
      const expiredId = await insertAlert(d, t.tenantId,
        { firstOffsetMs: -7_200_000, expiresOffsetMs: -3_600_000 });
      await d.client.query(`UPDATE technical_alerts SET state='AUTHORIZED',owner_token=$1
        WHERE alert_id IN ($2,$3)`, [randomUUID(), alertId, expiredId]);
      const original = await alertRow(d, alertId);
      const expired = await alertRow(d, expiredId);

      await Promise.all([new PgTechnicalAlertRepository(d.pool).recoverAbandoned(),
        new PgTechnicalAlertRepository(d.fixture.createPool()).recoverAbandoned()]);
      expect(await alertRow(d, alertId)).toEqual({ ...original, state: 'UNKNOWN' });
      expect(await alertRow(d, expiredId)).toEqual(expired);
    });
  });

  it('ignores an expired READY alert and never authorizes it', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider(); servers.push(server);
      const t = await d.makeTenant();
      const alertId = await insertAlert(d, t.tenantId,
        { firstOffsetMs: -7_200_000, expiresOffsetMs: -3_600_000 });
      expect(await dispatcher(d.pool, base).runOnce()).toEqual({ sent: 0, skipped: 0, failed: 0 });
      expect((await telegram(base)).attempts).toBe(0);
      expect(await alertRow(d, alertId)).toMatchObject({ state: 'READY', owner_token: null });
    });
  });

  it('serializes two workers so one logical alert gets one physical send', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider(); servers.push(server);
      const t = await d.makeTenant();
      await insertAlert(d, t.tenantId);
      const reports = await Promise.all([dispatcher(d.pool, base).runOnce(),
        dispatcher(d.pool, base).runOnce()]);
      expect(reports.reduce((sum, report) => sum + report.sent, 0)).toBe(1);
      expect((await telegram(base)).attempts).toBe(1);
      expect((await d.alerts(t.tenantId))[0]).toMatchObject({ state: 'ACCEPTED' });
    });
  });

  it('main composition delivers a pre-existing READY alert on startup', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider(); servers.push(server);
      const t = await d.makeTenant();
      const alertId = await insertAlert(d, t.tenantId);
      const app = await adminHttpProcess(d.fixture, d.config, { TELEGRAM_BOT_TOKEN: token,
        TELEGRAM_CHAT_ID: chatId, TELEGRAM_API_URL: base });
      try {
        await app.ready();
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if ((await telegram(base)).attempts === 1 && (await alertRow(d, alertId)).state === 'ACCEPTED') break;
          await delay(20);
        }
        expect((await telegram(base)).attempts).toBe(1);
        expect(await alertRow(d, alertId)).toMatchObject({ state: 'ACCEPTED' });
        app.assertSafeLogs();
      } finally { await app.stop(); }
    });
  });

  it.each(['active', 'crashed'] as const)('a second backend handles an %s sender without resending', async (scenario) => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider(); servers.push(server);
      const env = { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId, TELEGRAM_API_URL: base };
      const { tenantId } = await d.makeTenant();
      const alertId = await insertAlert(d, tenantId);
      await control(base, '/__mock__/next-telegram', { outcome: 'HANG' });

      const sender = await adminHttpProcess(d.fixture, d.config, env);
      let second: Awaited<ReturnType<typeof adminHttpProcess>> | undefined;
      try {
        await sender.ready();
        await waitFor(async () => (await telegram(base)).holding);
        const authorized = await alertRow(d, alertId);
        expect(authorized.state).toBe('AUTHORIZED');
        if (scenario === 'crashed') await sender.stop('SIGKILL');

        // A separate READY alert proves that the second process completed its
        // recovery scan and can still dispatch while the original HTTP is held.
        const markerTenant = await d.makeTenant();
        const markerId = await insertAlert(d, markerTenant.tenantId);
        second = await adminHttpProcess(d.fixture, d.config, env);
        await second.ready();
        await waitFor(async () => (await alertRow(d, markerId)).state === 'ACCEPTED');

        const expected = scenario === 'active' ? 'AUTHORIZED' : 'UNKNOWN';
        expect(await alertRow(d, alertId)).toEqual({ ...authorized, state: expected });
        expect((await telegram(base)).attempts).toBe(2);
        await control(base, '/__mock__/release-telegram');
        if (scenario === 'active') {
          await waitFor(async () => (await alertRow(d, alertId)).state === 'ACCEPTED');
        } else {
          expect((await alertRow(d, alertId)).state).toBe('UNKNOWN');
        }
        second.assertSafeLogs();
      } finally {
        await control(base, '/__mock__/release-telegram');
        await Promise.all([sender.stop(), second?.stop()]);
      }
    });
  });
});
