import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { MockProviderState } from './mock-provider-state.js';
import { mockCallBinding, mockCallMetadata } from './mock-call-lifecycle-port.js';
import { isAllowedTechnicalAlert } from '../modules/notifications/domain/technical-alert.js';

/**
 * Standalone LOCAL mock provider (external process). No production use; no
 * request body/PII logging; 16 KiB body cap; JSON only. `/__mock__/*` control
 * plane is mock-only and never exposed in a production composition. Zero-PII:
 * caller content is not persisted by the mock; created events keep only ids,
 * markers and UTC bounds in process memory.
 */

const MAX_BODY = 16 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed) return;
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(json);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_BODY) { reject(new Error('too-large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('bad-json')); } });
    req.on('error', reject);
  });
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function stateView(state: MockProviderState): { createdEventCount: number; createAttempts: number; holding: boolean } {
  return { createdEventCount: state.createdEventCount(), createAttempts: state.createAttemptCount(),
    holding: state.isHolding() };
}

export function createMockProviderServer(state: MockProviderState = new MockProviderState()): Server {
  return createServer((req, res) => { void handle(state, req, res); });
}

async function handle(state: MockProviderState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? '';
  const readOnlyMock = req.method === 'GET'
    && (url === '/__mock__/state' || url === '/__mock__/telegram-state' || url === '/__mock__/sms-state');
  if (req.method !== 'POST' && !readOnlyMock) { send(res, 405, { status: 'METHOD_NOT_ALLOWED' }); return; }
  try {
    const body = req.method === 'POST' ? await readJson(req) : {};
    if (url === '/__mock__/state') { send(res, 200, stateView(state)); return; }
    if (url === '/__mock__/telegram-state') { send(res, 200, state.telegramView()); return; }
    if (url === '/__mock__/sms-state') { send(res, 200, state.smsView()); return; }
    const b = (body ?? {}) as Record<string, unknown>;
    if (/^\/bot[0-9]+:[A-Za-z0-9_-]+\/sendMessage$/.test(url)) {
      const text = str(b.text);
      const fields = /^Gloso technical alert\ntenant_id: ([0-9a-f-]{36})\ncategory: ([A-Z_]+)\ncode: ([A-Z_]+)\nrequires_review: (true|false)$/.exec(text);
      if (!/^-?[0-9]{1,20}$/.test(str(b.chat_id)) || !fields || fields[0] !== text
        || !isAllowedTechnicalAlert({ tenantId: fields[1]!, category: fields[2]!, code: fields[3]!,
          requiresReview: fields[4] === 'true' })) { send(res, 400, { ok: false }); return; }
      const outcome = await state.sendTelegram(text);
      if (outcome === 'REJECTED') { send(res, 400, { ok: false }); return; }
      if (outcome === 'UNKNOWN') { send(res, 503, { ok: false }); return; }
      send(res, 200, { ok: true }); return;
    }
    switch (url) {
      case '/calls/inspect': {
        const binding = mockCallBinding.parse(body);
        send(res, 200, state.inspectCall(binding)); return;
      }
      case '/calendar/busy': {
        const r = state.readBusy(str(b.profileRef), str(b.calendarRef), num(b.rangeStart), num(b.rangeEnd));
        send(res, 200, r); return;
      }
      case '/calendar/events': {
        const r = await state.createEvent(str(b.profileRef), str(b.calendarRef), str(b.eventId), str(b.glosoProtocol),
          str(b.glosoOperation), num(b.startAt), num(b.endAt));
        // Insert finished but the backend must not see the answer: drop the
        // socket exactly as an accepted-but-lost provider response would.
        if (r === 'RESPONSE_LOST') { if (!res.destroyed) res.destroy(); return; }
        if (r === 'HTTP_409') { send(res, 409, { code: 'DUPLICATE' }); return; }
        if (r === 'HTTP_503') { send(res, 503, { code: 'UNAVAILABLE' }); return; }
        send(res, 200, { status: r }); return;
      }
      case '/calendar/inspect': {
        const r = state.inspectEvent(str(b.profileRef), str(b.calendarRef), str(b.eventId), str(b.glosoProtocol), str(b.glosoOperation));
        send(res, r === 'NOT_FOUND' ? 404 : 200, { status: r }); return;
      }
      case '/sms': { const r = await state.sendSms(str(b.profileRef)); send(res, 200, { status: r }); return; }
      // ---- mock-only control plane ----
      case '/__mock__/call-metadata': {
        const binding = mockCallBinding.parse(b.binding);
        const metadata = mockCallMetadata.parse(b.metadata);
        state.setCallMetadata(binding, metadata);
        send(res, 200, { ok: true }); return;
      }
      case '/__mock__/reset': { state.reset(); send(res, 200, { ok: true }); return; }
      case '/__mock__/busy': { state.addBusy(str(b.calendarRef), { startAt: num(b.startAt), endAt: num(b.endAt) }); send(res, 200, { ok: true }); return; }
      case '/__mock__/next-create': { state.nextCreate.set(str(b.profileRef), b.outcome as never); send(res, 200, { ok: true }); return; }
      case '/__mock__/release-create': { send(res, 200, { ok: true, released: state.releaseHeldCreate() }); return; }
      case '/__mock__/next-sms': { state.nextSms.set(str(b.profileRef), b.outcome as never); send(res, 200, { ok: true }); return; }
      case '/__mock__/release-sms': { state.releaseHeldSms(); send(res, 200, { ok: true }); return; }
      case '/__mock__/next-inspect': { state.nextInspect.set(str(b.profileRef), b.outcome as never); send(res, 200, { ok: true }); return; }
      case '/__mock__/next-telegram': { state.setNextTelegram(b.outcome as never); send(res, 200, { ok: true }); return; }
      case '/__mock__/release-telegram': { send(res, 200, { ok: true, released: state.releaseHeldTelegram() }); return; }
      case '/__mock__/busy-unavailable': {
        if (b.unavailable === true) state.busyUnavailable.add(str(b.profileRef)); else state.busyUnavailable.delete(str(b.profileRef));
        send(res, 200, { ok: true }); return;
      }
      case '/__mock__/busy-nested-error': {
        if (b.unavailable === true) state.busyNestedError.add(str(b.profileRef)); else state.busyNestedError.delete(str(b.profileRef));
        send(res, 200, { ok: true }); return;
      }
      case '/__mock__/sms-unavailable': {
        if (b.unavailable === true) state.smsUnavailable.add(str(b.profileRef)); else state.smsUnavailable.delete(str(b.profileRef));
        send(res, 200, { ok: true }); return;
      }
      case '/__mock__/inspect-unavailable': {
        if (b.unavailable === true) state.inspectUnavailable.add(str(b.profileRef)); else state.inspectUnavailable.delete(str(b.profileRef));
        send(res, 200, { ok: true }); return;
      }
      case '/__mock__/state': { send(res, 200, stateView(state)); return; }
      default: send(res, 404, { status: 'NOT_FOUND' }); return;
    }
  } catch { send(res, 400, { status: 'INVALID_REQUEST' }); }
}
