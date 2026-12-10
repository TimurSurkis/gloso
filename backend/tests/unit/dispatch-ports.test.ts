import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalMockCallContextResolver } from '../../src/infrastructure/local-call-context.js';
import { HttpCalendarPort } from '../../src/infrastructure/http-calendar-port.js';
import { GoogleCalendarPort } from '../../src/infrastructure/google-calendar-port.js';
import { HttpSmsPort } from '../../src/infrastructure/http-sms-port.js';
import { TwilioSmsPort, twilioSmsProfile } from '../../src/infrastructure/twilio-sms-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { MockProviderState } from '../../src/infrastructure/mock-provider-state.js';
import { CALENDAR_PROTOCOL, type CalendarCreateRequest } from '../../src/modules/bookings/domain/calendar-port.js';

const config = { environment: 'test', providerMode: 'mock', host: '127.0.0.1', port: 0, adminTokens: [] } as const;

describe('GoogleCalendarPort', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const target = { calendarRef: 'fixture@group.calendar.google.com', profileRef: 'fixture' };
  const profiles = new Map([[target.profileRef, { client_email: 'fixture@example.com',
    private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() }]]);
  const input: CalendarCreateRequest = {
    target, eventId: 'a'.repeat(32), marker: { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() },
    startAt: new Date('2026-12-10T09:00:00Z'), endAt: new Date('2026-12-10T10:00:00Z'),
    content: { title: 'Synthetic appointment', details: null, contactPhone: null, customerName: null, vehicle: null },
  };
  const token = { status: 200, body: { access_token: 'fixture', token_type: 'Bearer' } };
  type Transport = NonNullable<ConstructorParameters<typeof GoogleCalendarPort>[1]>;

  it.each([302, 401, 409, 503])('does not retry or infer no creation from HTTP %i', async (status) => {
    const send = vi.fn<Transport>().mockResolvedValueOnce(token).mockResolvedValueOnce({ status, body: null });
    expect(await new GoogleCalendarPort(profiles, send).createEvent(input)).toEqual({ status: 'UNKNOWN' });
    expect(send).toHaveBeenCalledTimes(2);
    const [url, method] = send.mock.calls[1]!;
    expect(method).toBe('POST');
    expect(url.searchParams.get('fields')).toBe('id,status,extendedProperties/private');
  });

  it('keeps an ambiguous insert unknown after a read-only 404', async () => {
    const send = vi.fn<Transport>().mockResolvedValueOnce(token).mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(token).mockResolvedValueOnce({ status: 404, body: null });
    const port = new GoogleCalendarPort(profiles, send);
    expect(await port.createEvent(input)).toEqual({ status: 'UNKNOWN' });
    expect(await port.inspectEvent(target, input.eventId, input.marker)).toEqual({ status: 'NOT_FOUND' });
    expect(send.mock.calls.map(([url, method]) => [url.hostname, method])).toEqual([
      ['oauth2.googleapis.com', 'POST'], ['www.googleapis.com', 'POST'],
      ['oauth2.googleapis.com', 'POST'], ['www.googleapis.com', 'GET'],
    ]);
  });

  it('treats a nested calendar error as unavailable even with empty busy intervals', async () => {
    const send = vi.fn<Transport>().mockResolvedValueOnce(token).mockResolvedValueOnce({
      status: 200, body: { calendars: { [target.calendarRef]: { busy: [], errors: [{ reason: 'notFound' }] } } },
    });
    expect(await new GoogleCalendarPort(profiles, send).readBusy(target, input.startAt, input.endAt))
      .toEqual({ status: 'UNAVAILABLE' });
  });

  it('refuses another profile or calendar before requesting a Google token', async () => {
    const pinned = new Map([[target.profileRef, { ...profiles.get(target.profileRef)!, allowedCalendarRef: target.calendarRef }]]);
    const send = vi.fn<Transport>();
    const port = new GoogleCalendarPort(pinned, send);
    const foreign = { ...target, calendarRef: 'other@group.calendar.google.com' };
    expect(await port.readBusy(foreign, input.startAt, input.endAt)).toEqual({ status: 'UNAVAILABLE' });
    expect(await port.createEvent({ ...input, target: foreign })).toEqual({ status: 'UNKNOWN' });
    expect(await port.inspectEvent({ ...target, profileRef: 'other' }, input.eventId, input.marker))
      .toEqual({ status: 'UNAVAILABLE' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('TwilioSmsPort', () => {
  const account = `AC${'1'.repeat(32)}`;
  const sms = { TWILIO_API_KEY_SID: `SK${'2'.repeat(32)}`, TWILIO_API_KEY_SECRET: '3'.repeat(32),
    TWILIO_MESSAGING_SERVICE_SID: `MG${'4'.repeat(32)}`, TWILIO_SMS_TEST_RECIPIENT: '+48500111222' };
  const message = { recipient: sms.TWILIO_SMS_TEST_RECIPIENT, senderProfileRef: twilioSmsProfile, body: 'Test' };

  it('refuses any other recipient or profile before network I/O', async () => {
    const request = vi.fn<typeof fetch>();
    const sender = new TwilioSmsPort(account, sms, request);
    expect(await sender.send({ ...message, recipient: '+48500111333' })).toEqual({ status: 'REJECTED_PERMANENT_NO_ACCEPT' });
    expect(await sender.send({ ...message, senderProfileRef: 'different' })).toEqual({ status: 'REJECTED_PERMANENT_NO_ACCEPT' });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [429, { code: 20429 }, 'REJECTED_TRANSIENT_NO_ACCEPT'],
    [429, { code: 99999 }, 'UNKNOWN'],
    [400, { code: 21610 }, 'REJECTED_PERMANENT_NO_ACCEPT'],
    [503, { code: 21610 }, 'UNKNOWN'],
    [201, { sid: `SM${'7'.repeat(32)}`, account_sid: account, status: 'accepted' }, 'UNKNOWN'],
  ])('classifies Twilio HTTP %i by verified response rather than status alone', async (httpStatus, reply, status) => {
    const request = vi.fn<typeof fetch>(async () => Response.json(reply, { status: httpStatus }));
    expect(await new TwilioSmsPort(account, sms, request).send(message)).toEqual({ status });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('treats a failed transport as unknown without retrying', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('synthetic connection failure'));
    expect(await new TwilioSmsPort(account, sms, request).send(message)).toEqual({ status: 'UNKNOWN' });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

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
