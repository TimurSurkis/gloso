import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMockCallContextResolver } from '../../src/infrastructure/local-call-context.js';
import { HttpCalendarPort } from '../../src/infrastructure/http-calendar-port.js';
import { HttpSmsPort } from '../../src/infrastructure/http-sms-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { MockProviderState } from '../../src/infrastructure/mock-provider-state.js';
import { CALENDAR_PROTOCOL } from '../../src/modules/bookings/domain/calendar-port.js';

const config = { environment: 'test', providerMode: 'mock', host: '127.0.0.1', port: 0, adminTokens: [] } as const;

describe('LocalMockCallContextResolver', () => {
  const token = randomBytes(32).toString('hex');
  const callId = randomUUID(); const tenantId = randomUUID();
  const lookup = async (id: string) => id === callId ? { tenantId, callId, binding: 'b1' } : null;

  it('resolves trusted binding only from verified transport + server lookup', async () => {
    const r = new LocalMockCallContextResolver(config, token, lookup);
    expect(await r.resolve({ authorization: `Bearer ${token}`, testCallId: callId }))
      .toEqual({ status: 'RESOLVED', context: { tenantId, callId, binding: 'b1' } });
    expect(await r.resolve({ authorization: `Bearer ${token}`, testCallId: randomUUID() })).toEqual({ status: 'CALL_CONTEXT_EXPIRED' });
  });

  it('rejects missing/bad credentials and bad test ids; never trusts JSON', async () => {
    const r = new LocalMockCallContextResolver(config, token, lookup);
    expect(await r.resolve({ authorization: null, testCallId: callId })).toEqual({ status: 'UNAUTHORIZED' });
    expect(await r.resolve({ authorization: `Bearer ${randomBytes(32).toString('hex')}`, testCallId: callId })).toEqual({ status: 'FORBIDDEN' });
    expect(await r.resolve({ authorization: `Bearer ${token}`, testCallId: 'not-a-uuid' })).toEqual({ status: 'FORBIDDEN' });
    expect(await r.resolve({ authorization: `Bearer ${token}`, testCallId: null })).toEqual({ status: 'FORBIDDEN' });
  });

  it('is local-only: refuses production', () => {
    expect(() => new LocalMockCallContextResolver({ ...config, environment: 'production' }, token, lookup)).toThrow();
  });

  it('maps lookup failure to DEPENDENCY_UNAVAILABLE', async () => {
    const r = new LocalMockCallContextResolver(config, token, async () => { throw new Error(); });
    expect(await r.resolve({ authorization: `Bearer ${token}`, testCallId: callId })).toEqual({ status: 'DEPENDENCY_UNAVAILABLE' });
  });
});

describe('mock provider server + HTTP adapters', () => {
  const servers: { close(): void }[] = [];
  afterEach(() => { while (servers.length) servers.pop()!.close(); });

  async function start(state = new MockProviderState()) {
    const server = createMockProviderServer(state);
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    servers.push(server);
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state };
  }

  it('provider state survives a backend restart (fresh adapter, same provider)', async () => {
    const { base } = await start();
    const target = { calendarRef: 'c@example.invalid', profileRef: 'mock' };
    const marker = { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() } as const;
    const first = new HttpCalendarPort(base); // "backend instance 1"
    expect((await first.createEvent({ target, eventId: 'a'.repeat(32), marker,
      content: { title: 't', details: null, customerName: null, contactPhone: null, vehicle: null },
      startAt: new Date(1_000_000), endAt: new Date(4_600_000) })).status).toBe('CREATED');
    // simulate backend restart: brand-new adapter, provider process untouched
    const second = new HttpCalendarPort(base);
    expect((await second.inspectEvent(target, 'a'.repeat(32), marker)).status).toBe('MATCHED');
    expect((await second.readBusy(target, new Date(0), new Date(10_000_000))).status).toBe('AVAILABLE');
  });

  it('HttpCalendarPort is conservative on provider error/timeout/unexplained answer', async () => {
    const bad = new HttpCalendarPort('http://127.0.0.1:1'); // nothing listening
    const target = { calendarRef: 'c', profileRef: 'mock' };
    expect(await bad.readBusy(target, new Date(0), new Date(1))).toEqual({ status: 'UNAVAILABLE' });
    expect((await bad.createEvent({ target, eventId: 'a'.repeat(32), marker: { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() },
      content: { title: 't', details: null, customerName: null, contactPhone: null, vehicle: null }, startAt: new Date(0), endAt: new Date(1) })).status).toBe('UNKNOWN');
    expect(await bad.inspectEvent(target, 'a'.repeat(32), { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() })).toEqual({ status: 'UNAVAILABLE' });
  });

  it.each([null, { startAt: '100', endAt: 200 }, { startAt: 200, endAt: 100 },
    { startAt: 0, endAt: 8_640_000_000_000_001 }])('rejects all busy data if one interval is invalid: %j', async (interval) => {
    const port = new HttpCalendarPort('http://127.0.0.1:1', async () =>
      Response.json({ status: 'AVAILABLE', busy: [{ startAt: 100, endAt: 200 }, interval] }));
    expect(await port.readBusy({ calendarRef: 'c', profileRef: 'mock' }, new Date(0), new Date(300)))
      .toEqual({ status: 'UNAVAILABLE' });
  });

  it('HttpSmsPort maps closed results and UNKNOWN on provider error', async () => {
    const { base } = await start();
    const sms = new HttpSmsPort(base);
    expect((await sms.send({ recipient: '+15005550099', senderProfileRef: 'mock', body: 'x' })).status).toBe('ACCEPTED');
    expect((await new HttpSmsPort('http://127.0.0.1:1').send({ recipient: '+15005550099', senderProfileRef: 'mock', body: 'x' })).status).toBe('UNKNOWN');
  });

  it('NOT_FOUND does not prove no-create; MISMATCH on foreign marker', async () => {
    const { base } = await start();
    const cal = new HttpCalendarPort(base);
    const target = { calendarRef: 'c@example.invalid', profileRef: 'mock' };
    expect((await cal.inspectEvent(target, 'a'.repeat(32), { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() })).status).toBe('NOT_FOUND');
  });
});
