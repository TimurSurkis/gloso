import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { isAllowedTechnicalAlert } from '../../src/modules/notifications/domain/technical-alert.js';
import type { TechnicalAlertPayload } from '../../src/modules/notifications/domain/technical-alert.js';
import { DispatchTechnicalAlerts, TechnicalAlertRateLimiter } from '../../src/modules/notifications/application/dispatch-technical-alerts.js';
import { TelegramTechnicalAlertPort, renderTechnicalAlert } from '../../src/infrastructure/telegram-technical-alert-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';

const payload: TechnicalAlertPayload = { tenantId: '11111111-1111-4111-8111-111111111111',
  category: 'SMS_FAILURE', code: 'SMS_REJECTED', requiresReview: true };
const token = '123456:TEST_TOKEN_VALUE';

describe('R-06 technical alert allowlist and renderer', () => {
  it('accepts exactly the stored safe allowlist', () => {
    expect(isAllowedTechnicalAlert(payload)).toBe(true);
    expect(isAllowedTechnicalAlert({ ...payload, requiresReview: false })).toBe(false);
    expect(isAllowedTechnicalAlert({ ...payload, category: 'PILOT_EXPIRED', code: 'PILOT_ENDED',
      requiresReview: false })).toBe(true);
    expect(isAllowedTechnicalAlert({ ...payload, category: 'PILOT_EXPIRED', code: 'PILOT_ENDED',
      requiresReview: true })).toBe(false);
    expect(isAllowedTechnicalAlert({ ...payload, code: 'SMS_OTHER' })).toBe(false);
    expect(isAllowedTechnicalAlert({ ...payload, category: 'OTHER' })).toBe(false);
  });

  it('renders only the four safe fields, with no URL/contact/markup', () => {
    const text = renderTechnicalAlert(payload);
    expect(text).toBe(['Gloso technical alert', `tenant_id: ${payload.tenantId}`,
      'category: SMS_FAILURE', 'code: SMS_REJECTED', 'requires_review: true'].join('\n'));
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toContain('+48');
    expect(text).not.toContain('@');
    expect(text).not.toContain('<');
  });
});

describe('R-06 local rate limiter', () => {
  it('allows one send per tenant per process minute and caps the process at ten', () => {
    const limiter = new TechnicalAlertRateLimiter();
    expect(limiter.check('t1', 1_000)).toBe('ALLOWED');
    limiter.record('t1', 1_000, 120_000);
    expect(limiter.check('t1', 60_999)).toBe('TENANT_LIMIT');
    for (let index = 0; index < 9; index += 1) {
      const tenant = `t${index + 2}`;
      expect(limiter.check(tenant, 1_002)).toBe('ALLOWED');
      limiter.record(tenant, 1_002, 120_000);
    }
    expect(limiter.check('t11', 60_999)).toBe('GLOBAL_LIMIT');
    expect(limiter.check('t1', 61_000)).toBe('ALLOWED');
  });

  it('rejects invalid construction bounds', () => {
    expect(() => new TechnicalAlertRateLimiter(0)).toThrow('TECHNICAL_ALERT_CONFIGURATION_INVALID');
    expect(() => new TechnicalAlertRateLimiter(10, 0)).toThrow('TECHNICAL_ALERT_CONFIGURATION_INVALID');
    expect(() => new TechnicalAlertRateLimiter(10, 1, 0)).toThrow('TECHNICAL_ALERT_CONFIGURATION_INVALID');
  });
});

it('does not send if the alert expires between authorization and dispatch', async () => {
  const candidate = { tenantId: payload.tenantId, alertId: 'alert' };
  const dispatcher = new DispatchTechnicalAlerts({
    listReady: async () => [candidate],
    attempt: async (_candidate, deliver) => deliver({ payload, expiresAt: 1_000 }),
  }, {
    send: async () => { expect.unreachable(); },
  }, undefined, undefined, () => 1_000);
  expect(await dispatcher.runOnce()).toEqual({ sent: 0, skipped: 1, failed: 0 });
});

describe('TelegramTechnicalAlertPort', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    servers.length = 0;
  });

  async function start() {
    const server = createMockProviderServer();
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function control(base: string, path: string, body: unknown = {}): Promise<void> {
    await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body) });
  }

  it('maps provider answers without retrying or echoing content', async () => {
    const base = await start();
    const port = new TelegramTechnicalAlertPort(base, token, '-100123');
    expect(await port.send(payload)).toBe('ACCEPTED');

    await control(base, '/__mock__/next-telegram', { outcome: 'REJECTED' });
    expect(await port.send(payload)).toBe('REJECTED');

    await control(base, '/__mock__/next-telegram', { outcome: 'UNKNOWN' });
    expect(await port.send(payload)).toBe('UNKNOWN');

    const view = await (await fetch(`${base}/__mock__/telegram-state`)).json() as {
      attempts: number; sends: { text: string }[] };
    expect(view.attempts).toBe(3);
    expect(view.sends).toHaveLength(3);
    expect(view.sends[0]).toEqual({ text: renderTechnicalAlert(payload) });
  });

  it('treats a hung send as UNKNOWN and never retries', async () => {
    const base = await start();
    await control(base, '/__mock__/next-telegram', { outcome: 'HANG' });
    const port = new TelegramTechnicalAlertPort(base, token, '-100123', fetch, 30);
    expect(await port.send(payload)).toBe('UNKNOWN');
    await control(base, '/__mock__/release-telegram');
    const view = await (await fetch(`${base}/__mock__/telegram-state`)).json() as { attempts: number };
    expect(view.attempts).toBe(1);
  });

  it('treats a connection failure as UNKNOWN', async () => {
    const port = new TelegramTechnicalAlertPort('http://127.0.0.1:1', token, '-100123');
    expect(await port.send(payload)).toBe('UNKNOWN');
  });
});
