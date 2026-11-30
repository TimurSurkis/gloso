import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { MockProviderState } from './mock-provider-state.js';

/**
 * Standalone LOCAL mock provider (external process). No production use; no
 * request body/PII logging; 16 KiB body cap; JSON only. `/__mock__/*` control
 * plane is mock-only and never exposed in a production composition. Zero-PII:
 * caller content is not persisted by the mock; created events keep only ids,
 * markers and UTC bounds in process memory.
 */

const MAX_BODY = 16 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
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

export function createMockProviderServer(state: MockProviderState = new MockProviderState()): Server {
  return createServer((req, res) => { void handle(state, req, res); });
}

async function handle(state: MockProviderState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? '';
  if (req.method !== 'POST' && !(req.method === 'GET' && url === '/__mock__/state')) { send(res, 405, { status: 'METHOD_NOT_ALLOWED' }); return; }
  try {
    const body = req.method === 'POST' ? await readJson(req) : {};
    if (url === '/__mock__/state') { send(res, 200, { createdEventCount: state.createdEventCount() }); return; }
    const b = (body ?? {}) as Record<string, unknown>;
    switch (url) {
      case '/calendar/busy': {
        const r = state.readBusy(str(b.profileRef), str(b.calendarRef), num(b.rangeStart), num(b.rangeEnd));
        send(res, 200, r); return;
      }
      case '/calendar/events': {
        const r = state.createEvent(str(b.profileRef), str(b.calendarRef), str(b.eventId), str(b.glosoProtocol),
          str(b.glosoOperation), num(b.startAt), num(b.endAt));
        send(res, 200, { status: r }); return;
      }
      case '/calendar/inspect': {
        const r = state.inspectEvent(str(b.profileRef), str(b.calendarRef), str(b.eventId), str(b.glosoProtocol), str(b.glosoOperation));
        send(res, 200, { status: r }); return;
      }
      case '/sms': { const r = state.sendSms(str(b.profileRef), str(b.recipient), str(b.body)); send(res, 200, { status: r }); return; }
      // ---- mock-only control plane ----
      case '/__mock__/reset': { state.reset(); send(res, 200, { ok: true }); return; }
      case '/__mock__/busy': { state.addBusy(str(b.calendarRef), { startAt: num(b.startAt), endAt: num(b.endAt) }); send(res, 200, { ok: true }); return; }
      case '/__mock__/next-create': { state.nextCreate.set(str(b.profileRef), b.outcome as never); send(res, 200, { ok: true }); return; }
      case '/__mock__/next-sms': { state.nextSms.set(str(b.profileRef), b.outcome as never); send(res, 200, { ok: true }); return; }
      case '/__mock__/next-inspect': { state.nextInspect.set(str(b.profileRef), b.outcome as never); send(res, 200, { ok: true }); return; }
      case '/__mock__/busy-unavailable': {
        if (b.unavailable === true) state.busyUnavailable.add(str(b.profileRef)); else state.busyUnavailable.delete(str(b.profileRef));
        send(res, 200, { ok: true }); return;
      }
      case '/__mock__/sms-unavailable': {
        if (b.unavailable === true) state.smsUnavailable.add(str(b.profileRef)); else state.smsUnavailable.delete(str(b.profileRef));
        send(res, 200, { ok: true }); return;
      }
      case '/__mock__/state': { send(res, 200, { createdEventCount: state.createdEventCount() }); return; }
      default: send(res, 404, { status: 'NOT_FOUND' }); return;
    }
  } catch { send(res, 400, { status: 'INVALID_REQUEST' }); }
}
