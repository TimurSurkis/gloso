import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpCalendarPort } from '../../src/infrastructure/http-calendar-port.js';
import { CALENDAR_PROTOCOL } from '../../src/modules/bookings/domain/calendar-port.js';
import { createMockProviderServer } from '../../src/infrastructure/mock-provider-server.js';
import { MockProviderState } from '../../src/infrastructure/mock-provider-state.js';

/**
 * Managed mock create phases (spec-local-core-contracts §3): request accepted
 * but not inserted, insert finished but the response lost, recovery reads
 * unavailable, and the mutating-call counter independent from created events.
 */

const target = { calendarRef: 'phases@example.invalid', profileRef: 'mock' };
const content = { title: 't', details: null, customerName: null, contactPhone: null, vehicle: null };

describe('managed mock Calendar create phases', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    servers.length = 0;
  });

  async function start() {
    const state = new MockProviderState();
    const server = createMockProviderServer(state);
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    return { state, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  async function control(base: string, path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body) });
    return await response.json() as Record<string, unknown>;
  }

  it('keeps an accepted create in flight: the event is NOT_FOUND until release', async () => {
    const { state, base } = await start();
    await control(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'HOLD_BEFORE_INSERT' });
    const calendar = new HttpCalendarPort(base);
    const marker = { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() } as const;
    const eventId = 'a'.repeat(32);

    const pending = calendar.createEvent({ target, eventId, marker, content,
      startAt: new Date(1_000_000), endAt: new Date(4_600_000) });
    for (let attempt = 0; attempt < 100 && !state.isHolding(); attempt += 1) await delay(10);
    expect(state.isHolding()).toBe(true);
    expect(state.createdEventCount()).toBe(0);
    expect(await calendar.inspectEvent(target, eventId, marker)).toEqual({ status: 'NOT_FOUND' });

    expect(await control(base, '/__mock__/release-create', {})).toMatchObject({ released: true });
    expect((await pending).status).toBe('CREATED');
    expect(await calendar.inspectEvent(target, eventId, marker)).toEqual({ status: 'MATCHED' });
    expect(state.createAttemptCount()).toBe(1);
    expect(state.createdEventCount()).toBe(1);
  });

  it('finishes the insert then drops the response: a restarted adapter still matches', async () => {
    const { state, base } = await start();
    await control(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'INSERTED_RESPONSE_LOST' });
    const marker = { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() } as const;
    const eventId = 'b'.repeat(32);

    expect((await new HttpCalendarPort(base).createEvent({ target, eventId, marker, content,
      startAt: new Date(1_000_000), endAt: new Date(4_600_000) })).status).toBe('UNKNOWN');
    expect(state.createdEventCount()).toBe(1);
    expect(await new HttpCalendarPort(base).inspectEvent(target, eventId, marker)).toEqual({ status: 'MATCHED' });
    expect(state.createAttemptCount()).toBe(1);
  });

  it('counts mutating calls separately and withholds evidence while reads are unavailable', async () => {
    const { state, base } = await start();
    const calendar = new HttpCalendarPort(base);
    const marker = { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: randomUUID() } as const;
    const eventId = 'c'.repeat(32);
    await control(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'UNKNOWN' });
    expect((await calendar.createEvent({ target, eventId, marker, content,
      startAt: new Date(1_000_000), endAt: new Date(4_600_000) })).status).toBe('UNKNOWN');
    expect(state.createAttemptCount()).toBe(1);
    expect(state.createdEventCount()).toBe(0);

    await control(base, '/__mock__/next-create', { profileRef: 'mock', outcome: 'CREATED' });
    expect((await calendar.createEvent({ target, eventId, marker, content,
      startAt: new Date(1_000_000), endAt: new Date(4_600_000) })).status).toBe('CREATED');
    await control(base, '/__mock__/inspect-unavailable', { profileRef: 'mock', unavailable: true });
    expect(await calendar.inspectEvent(target, eventId, marker)).toEqual({ status: 'UNAVAILABLE' });
    await control(base, '/__mock__/inspect-unavailable', { profileRef: 'mock', unavailable: false });
    expect(await calendar.inspectEvent(target, eventId, marker)).toEqual({ status: 'MATCHED' });
    expect(state.createAttemptCount()).toBe(2);
  });
});
