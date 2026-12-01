import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { DispatchRelay } from '../../src/modules/relay/application/dispatch-relay.js';
import { HttpSmsPort } from '../../src/infrastructure/http-sms-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { withOperationFixture } from '../helpers/operation-fixtures.js';

async function startProvider(): Promise<{ server: Server; base: string }> {
  const server = createMockProviderServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe('DispatchRelay end-to-end on isolated PostgreSQL + external mock provider', () => {
  it('claims one RELAY_SMS, sends once and finalizes COMPLETED + RELAY_SENT', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant({ mode: 'RELAY' });
        const dispatch = new DispatchRelay(d.claim, d.authorize, d.finalize, new HttpSmsPort(base), async () => {});
        const result = await dispatch.execute({ trusted: d.context(t), body: 'Gloso: nowa zapytanie' }, d.permit);
        expect(result).toEqual({ status: 'COMPLETED', operationId: expect.any(String) });
        if (result.status !== 'COMPLETED') throw new Error('unreachable');
        expect(await d.operation(result.operationId)).toMatchObject({ kind: 'RELAY_SMS', status: 'COMPLETED',
          result_code: 'ACCEPTED_BY_PROVIDER', dispatch_state: 'AUTHORIZED', dispatch_attempt: 1, calendar_ref: null });
        expect(await d.session(t)).toMatchObject({ handling_state: 'HANDLED' });
        expect(await d.bookingGate(t.tenantId)).toMatchObject({ state: 'IDLE' });
        expect((await d.audit(t.tenantId))?.payload.outcome).toBe('RELAY_SENT');
        // body never persisted
        expect(JSON.stringify(await d.operation(result.operationId))).not.toContain('zapytanie');
      } finally { server.close(); }
    });
  });

  it('UNKNOWN SMS becomes UNCERTAIN without resend', async () => {
    await withOperationFixture(async (d) => {
      const { server, base } = await startProvider();
      try {
        const t = await d.makeTenant({ mode: 'RELAY' });
        await fetch(`${base}/__mock__/sms-unavailable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileRef: 'mock', unavailable: true }) });
        let sends = 0;
        const counting = { send: async () => { sends += 1; return { status: 'UNKNOWN' as const }; } };
        const dispatch = new DispatchRelay(d.claim, d.authorize, d.finalize, counting, async () => {});
        const result = await dispatch.execute({ trusted: d.context(t), body: 'x' }, d.permit);
        expect(result).toMatchObject({ status: 'UNCERTAIN' });
        expect(sends).toBe(1); // no blind retry
        expect(await d.session(t)).toMatchObject({ handling_state: 'UNCERTAIN' });
      } finally { server.close(); }
    });
  });

  it('retries proven transient no-accept in memory (max 3, 1s/3s) then finalizes FAILED NOT_SENT', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant({ mode: 'RELAY' });
      let sends = 0; const delays: number[] = [];
      const flaky = { send: async () => { sends += 1; return { status: 'REJECTED_TRANSIENT_NO_ACCEPT' as const }; } };
      const dispatch = new DispatchRelay(d.claim, d.authorize, d.finalize, flaky, async (ms) => { delays.push(ms); });
      const result = await dispatch.execute({ trusted: d.context(t), body: 'x' }, d.permit);
      expect(result).toMatchObject({ status: 'FAILED', resultCode: 'NOT_SENT' });
      expect(sends).toBe(3);
      expect(delays).toEqual([1_000, 3_000]);
      expect(await d.session(t)).toMatchObject({ handling_state: 'OPEN' });
      const alerts = (await d.alerts(t.tenantId)).filter((a) => a.category === 'SMS_FAILURE');
      expect(alerts).toHaveLength(1); // one logical signal on final NOT_SENT
      expect(alerts[0]).toMatchObject({ code: 'SMS_NOT_SENT', requires_review: true });
      expect((await d.operation((result as { operationId: string }).operationId)).sms_alert_recorded).toBe(true);
    });
  });

  it('permanent no-accept is not retried and finalizes FAILED REJECTED_NO_EFFECT', async () => {
    await withOperationFixture(async (d) => {
      const t = await d.makeTenant({ mode: 'RELAY' });
      let sends = 0;
      const perm = { send: async () => { sends += 1; return { status: 'REJECTED_PERMANENT_NO_ACCEPT' as const }; } };
      const dispatch = new DispatchRelay(d.claim, d.authorize, d.finalize, perm, async () => {});
      const result = await dispatch.execute({ trusted: d.context(t), body: 'x' }, d.permit);
      expect(result).toMatchObject({ status: 'FAILED', resultCode: 'REJECTED_NO_EFFECT' });
      expect(sends).toBe(1);
      const alerts = (await d.alerts(t.tenantId)).filter((a) => a.category === 'SMS_FAILURE');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ code: 'SMS_REJECTED', requires_review: true });
      expect((await d.operation((result as { operationId: string }).operationId)).sms_alert_recorded).toBe(true);
    });
  });
});
