import { Router } from 'express';
import type { Request, Response } from 'express';
import { strictJson } from './admin-transport.js';
import { DateTime } from 'luxon';
import type { Pool } from 'pg';
import type { CallContext, CallContextResolver, TransportCredentials } from '../modules/calls/domain/call-context.js';
import { ToolRequestInvalid, parseAvailabilityRequest, parseBookingRequest, parseRelayRequest, scanMissing }
  from '../modules/calls/domain/tool-request.js';
import { contactCountryAllowed, normalizeContactPhone } from '../modules/calls/application/tool-phone.js';
import type { EncryptionPermit } from '../modules/audit/application/ports.js';
import type { DispatchBooking } from '../modules/bookings/application/dispatch-booking.js';
import type { DispatchRelay } from '../modules/relay/application/dispatch-relay.js';
import { renderRelayBody } from '../modules/relay/application/relay-sms.js';
import type { RelayBodyInput, RelaySmsReason } from '../modules/relay/application/relay-sms.js';
import { checkSmsBody } from '../modules/relay/domain/sms-body.js';
import type { CalendarEventContent, CalendarPort } from '../modules/bookings/domain/calendar-port.js';
import type { SlotTokenCodec } from '../modules/scheduling/domain/slot-token.js';
import type { OperationStatus, OperationResultCode, NotificationStatus } from '../modules/calls/domain/operation.js';
import type { RelayReason, RelayTokenCodec } from '../modules/relay/domain/relay-token.js';
import type { HolidayCalendar } from '../modules/scheduling/domain/holiday-calendar.js';
import { HolidayCoverageUnavailable } from '../modules/scheduling/domain/holiday-calendar.js';
import type { Schedule } from '../modules/scheduling/domain/schedule.js';
import { InvalidScheduleInput, SCHEDULING_TIMEZONE } from '../modules/scheduling/domain/schedule.js';
import { normalizeSpokenServiceLabel } from '../modules/scheduling/domain/spoken-service.js';
import { findAvailableSlots } from '../modules/scheduling/application/find-slots.js';
import { scheduleInputSchema } from '../modules/tenants/application/configuration-input.js';

export type { RelayBodyInput } from '../modules/relay/application/relay-sms.js';

/**
 * HTTP Tools (R-05 §4/§10/§12, D-078). POST only. Trusted context comes ONLY
 * from `CallContextResolver` over verified transport; `tenant_id`, `call_id`,
 * `agent_id` or any identity in JSON/query are never authority. No provider
 * HTTP runs inside SQL. `INCOMPLETE_REQUEST` happens BEFORE any external
 * action / operation intent / gate claim / partial storage and is NOT an
 * audit `ERROR`. No PII in responses or errors; `Cache-Control: no-store`.
 *
 * Production transport remains blocked on V-02.
 */

const TOOLS_BODY_LIMIT = 16 * 1024;
const CONTEXT_BODY_LIMIT = 2 * 1024;

export interface RelayToolsDependencies {
  readonly pool: Pool;
  readonly resolver: CallContextResolver;
  readonly dispatchRelay: DispatchRelay;
  readonly relayToken: RelayTokenCodec;
  readonly permitProvider: () => Promise<EncryptionPermit>;
  readonly isReady: () => boolean;
  readonly reportInternalError: () => void;
  readonly stagingRelayReplay?: boolean;
  readonly stagingRelayTimeout?: DispatchRelay;
  /** Memory-only SMS body renderer for a single relay request. */
  readonly renderRelayBody?: (input: RelayBodyInput) => string;
  /** Test seam only; production uses the real clock. */
  readonly now?: () => Date;
}

export interface ToolsDependencies extends RelayToolsDependencies {
  readonly dispatchBooking: DispatchBooking;
  readonly slotToken: SlotTokenCodec;
  readonly calendar: CalendarPort;
  readonly holidays: HolidayCalendar;
}

class ToolError extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra?: Record<string, unknown>) {
    super(code); this.name = 'ToolError';
  }
}

class ToolsRateLimits {
  readonly #hits = new Map<string, number[]>();
  constructor(private readonly max = 120, private readonly windowMs = 60_000) {}
  take(key: string, now = Date.now()): number | null {
    const floor = now - this.windowMs;
    const list = (this.#hits.get(key) ?? []).filter((t) => t > floor);
    if (list.length >= this.max) { this.#hits.set(key, list); return Math.ceil((list[0]! + this.windowMs - now) / 1000) || 1; }
    list.push(now); this.#hits.set(key, list); return null;
  }
}

function transportOf(request: Request): TransportCredentials {
  const auth = request.headersDistinct.authorization;
  const test = request.headersDistinct['x-test-call-id'];
  const correlation = request.headersDistinct['x-gloso-probe-correlation'];
  return {
    authorization: auth?.length === 1 ? auth[0]! : null,
    testCallId: test?.length === 1 ? test[0]! : null,
    ...(correlation?.length === 1 && test === undefined ? { sipCorrelation: correlation[0]! } : {}),
  };
}

async function readToolsJson(request: Request, limit: number): Promise<unknown> {
  const ct = request.headers['content-type'];
  if (request.headers['content-encoding'] !== undefined
    || typeof ct !== 'string' || !/^application\/json\s*(;\s*charset=utf-8)?$/i.test(ct))
    throw new ToolError(415, 'UNSUPPORTED_MEDIA_TYPE');
  const declared = request.headers['content-length'];
  if (declared !== undefined && (declared.trim() === '' || !/^\d+$/.test(declared) || Number(declared) > limit
    || request.headers['transfer-encoding'] !== undefined)) throw new ToolError(413, 'PAYLOAD_TOO_LARGE');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > limit) throw new ToolError(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(buf);
  }
  if (size > limit) throw new ToolError(413, 'PAYLOAD_TOO_LARGE');
  // strictJson: rejects repeated keys, depth>12, invalid Unicode, non-object root, no raw parser output.
  const bytes = Buffer.concat(chunks);
  try { return strictJson(bytes); }
  catch (e: unknown) {
    const status = (e as { status?: number }).status; const code = (e as { code?: string }).code;
    const field = (e as { field?: string }).field; const fieldCode = (e as { fieldCode?: string }).fieldCode;
    if (status === 413) throw new ToolError(413, 'PAYLOAD_TOO_LARGE');
    throw new ToolError(400, code === 'INVALID_REQUEST' ? 'INVALID_REQUEST' : 'INVALID_REQUEST',
      { invalid_fields: [{ field: field ?? (fieldCode === 'INVALID_TYPE' ? '$' : 'body'), code: fieldCode ?? 'INVALID_FORMAT' }] });
  } finally { bytes.fill(0); }
}

function rejectToolsQuery(request: Request): void {
  if (request.url.includes('?')) throw new ToolError(400, 'INVALID_REQUEST', { invalid_fields: [{ field: 'query', code: 'UNKNOWN_FIELDS' }] });
}

function toolsIncomplete(missing: readonly string[]): never {
  throw new ToolError(400, 'INCOMPLETE_REQUEST', { missing_fields: missing });
}

function respondToolError(response: Response, error: unknown, report: () => void): void {
  if (response.headersSent || response.destroyed) return;
  if (error instanceof ToolError) {
    response.set('Connection', 'close').status(error.status).json({ code: error.code, ...(error.extra ?? {}) }); return;
  }
  if (error instanceof ToolRequestInvalid) {
    response.status(400).json({ code: 'INVALID_REQUEST', invalid_fields: [{ field: error.field, code: error.fieldCode }] }); return;
  }
  report(); response.status(500).json({ code: 'INTERNAL_ERROR' });
}

// ---- OperationReplay (R-05 §10): no original payload, no changed-arg check ----
function replayResult(result: unknown): { status: number; body: unknown } {
  const r = result as { operationKind?: string; operationStatus?: OperationStatus; resultCode?: OperationResultCode | null; notificationStatus?: NotificationStatus | null };
  if (typeof r.operationKind !== 'string' || typeof r.operationStatus !== 'string') return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
  return { status: 200, body: operationReplay({ operationKind: r.operationKind, operationStatus: r.operationStatus,
    resultCode: r.resultCode ?? null, notificationStatus: r.notificationStatus ?? null }) };
}

// ---- OperationReplay (R-05 §10): no original payload, no changed-arg check ----
function operationReplay(r: { operationKind: string; operationStatus: OperationStatus; resultCode: OperationResultCode | null; notificationStatus: NotificationStatus | null }): Record<string, unknown> {
  return { status: 'OPERATION_REPLAY', result_scope: 'ORIGINAL_OPERATION',
    operation_kind: r.operationKind, operation_status: r.operationStatus,
    result_code: r.resultCode, notification_status: r.notificationStatus };
}

interface TenantFlags { mode: string; lifecycle: string; configVersion: string; allowedCountries: string[] | null; gateState: string }

async function readTenantFlags(pool: Pool, tenantId: string): Promise<TenantFlags | null> {
  const cfg = await pool.query<{ mode: string; lifecycle: string; configVersion: string; allowedCountries: string[] | null }>(
    `SELECT mode,lifecycle,config_version::text AS "configVersion",allowed_contact_countries AS "allowedCountries"
     FROM public.tenant_config WHERE tenant_id=$1`, [tenantId]);
  const c = cfg.rows[0]; if (c === undefined) return null;
  const gate = await pool.query<{ state: string }>(`SELECT state FROM public.booking_gates WHERE tenant_id=$1`, [tenantId]);
  return { mode: c.mode, lifecycle: c.lifecycle, configVersion: c.configVersion,
    allowedCountries: c.allowedCountries, gateState: gate.rows[0]?.state ?? 'IDLE' };
}

interface SessionState extends Record<string, unknown> { handling: string; aiState: string; presence: string; expiresAt: Date }

async function readSessionState(pool: Pool, tenantId: string, callId: string): Promise<SessionState | null> {
  const result = await pool.query<SessionState>(
    `SELECT handling_state AS handling,ai_state AS "aiState",ai_presence AS presence,expires_at AS "expiresAt"
     FROM public.call_sessions WHERE tenant_id=$1 AND call_id=$2 AND expires_at>clock_timestamp()`,
    [tenantId, callId]);
  return result.rows[0] ?? null;
}

interface AvailabilityState extends SessionState {
  mode: string; lifecycle: string; configVersion: string;
  minimumLead: number; horizonDays: number; slotStep: number; buffer: number;
  closeOnHolidays: boolean; schedule: unknown;
  calendarRef: string | null; calendarProfileRef: string | null; gateState: string;
}

async function readAvailabilityState(pool: Pool, tenantId: string, callId: string): Promise<AvailabilityState | null> {
  const result = await pool.query<AvailabilityState>(
    `SELECT c.mode,c.lifecycle,c.config_version::text AS "configVersion",
       c.minimum_lead_minutes AS "minimumLead",c.horizon_days AS "horizonDays",
       c.slot_step_minutes AS "slotStep",c.buffer_minutes AS buffer,
       c.close_on_public_holidays AS "closeOnHolidays",c.schedule,
       c.calendar_ref AS "calendarRef",c.calendar_profile_ref AS "calendarProfileRef",
       s.handling_state AS handling,s.ai_state AS "aiState",s.ai_presence AS presence,
       s.expires_at AS "expiresAt",COALESCE(g.state,'IDLE') AS "gateState"
     FROM public.tenant_config c
     JOIN public.call_sessions s ON s.tenant_id=c.tenant_id AND s.call_id=$2 AND s.expires_at>clock_timestamp()
     LEFT JOIN public.booking_gates g ON g.tenant_id=c.tenant_id
     WHERE c.tenant_id=$1`, [tenantId, callId]);
  return result.rows[0] ?? null;
}

function nowOf(deps: RelayToolsDependencies): Date { return deps.now?.() ?? new Date(); }

function issueRelayToken(deps: RelayToolsDependencies, context: CallContext, configVersion: string,
  reason: RelayReason, now: Date, sessionExpiry: Date): string {
  try {
    return deps.relayToken.issue({ tenantId: context.tenantId, callId: context.callId, configVersion, reason },
      now, sessionExpiry);
  } catch { throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE'); }
}

function relayRequired(reason: string, relayToken: string | null): { status: number; body: unknown } {
  return { status: 200, body: { status: 'RELAY_REQUIRED', reason, relay_token: relayToken } };
}

function parseStoredSchedule(value: unknown): Schedule {
  const parsed = scheduleInputSchema.safeParse(value);
  if (!parsed.success) throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
  return { weekly: parsed.data.weekly, exceptions: parsed.data.exceptions };
}

export function toolsRoutes(deps: ToolsDependencies | RelayToolsDependencies): Router {
  return createTools(deps).router;
}

/** HTTP and bound in-process callers share the same validation and dispatch. */
export function createTools(deps: ToolsDependencies | RelayToolsDependencies) {
  const router = Router({ caseSensitive: true, strict: true });
  const limits = new ToolsRateLimits();
  const renderRelay = deps.renderRelayBody ?? renderRelayBody;
  const booking = 'dispatchBooking' in deps ? deps : undefined;

  const handler = (path: string, limit: number,
    run: (request: Request, body: unknown, context: CallContext) => Promise<{ status: number; body: unknown }>) => {
    router.all(path, async (request, response) => {
      if (request.method !== 'POST') { response.set('Allow', 'POST').status(405).json({ code: 'METHOD_NOT_ALLOWED' }); return; }
      if (!deps.isReady()) { response.status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' }); return; }
      const timer = setTimeout(() => {
        if (!response.headersSent && !response.destroyed) response.status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' });
      }, 30_000); timer.unref();
      try {
        rejectToolsQuery(request);
        // 1) size/JSON transport checks before anything else
        const body = await readToolsJson(request, limit);
        // 2) authentication / trusted binding BEFORE any D-078 scan
        let resolution;
        try { resolution = await deps.resolver.resolve(transportOf(request)); }
        catch { resolution = { status: 'DEPENDENCY_UNAVAILABLE' as const }; }
        if (resolution.status === 'UNAUTHORIZED') throw new ToolError(401, 'UNAUTHORIZED');
        if (resolution.status === 'FORBIDDEN') throw new ToolError(403, 'FORBIDDEN');
        if (resolution.status === 'CALL_CONTEXT_EXPIRED') throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
        if (resolution.status === 'DEPENDENCY_UNAVAILABLE') throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
        const context = resolution.context;
        // rate limit per verified call
        const retry = limits.take(context.callId);
        if (retry !== null) { response.set('Retry-After', String(retry)).status(429).json({ code: 'RATE_LIMITED' }); return; }
        const result = await run(request, body, context);
        if (!response.headersSent && !response.destroyed) response.status(result.status).json(result.body);
      } catch (error: unknown) { respondToolError(response, error, deps.reportInternalError); }
      finally { clearTimeout(timer); }
    });
  };

  const enabledServices = (tenantId: string) => deps.pool.query<{ id: string; name: string; durationMinutes: number }>(
    `SELECT id,name,duration_minutes AS "durationMinutes" FROM public.services
     WHERE tenant_id=$1 AND enabled=true ORDER BY id`, [tenantId]);

  async function findNamedService(tenantId: string, name: string) {
    const requested = normalizeSpokenServiceLabel(name);
    const { rows } = await enabledServices(tenantId);
    const matches = rows.filter((service) => normalizeSpokenServiceLabel(service.name) === requested);
    return matches.length === 1 ? { ...matches[0]!, enabled: true } : null;
  }

  // ---- POST /tools/context : body exactly {} ----
  handler('/tools/context', CONTEXT_BODY_LIMIT, async (_request, body, context) => {
    if (Object.keys(body as Record<string, unknown>).length !== 0)
      throw new ToolError(400, 'INVALID_REQUEST', { invalid_fields: [{ field: '$', code: 'UNKNOWN_FIELDS' }] });
    const cfg = await deps.pool.query<{ mode: string; lifecycle: string; configVersion: string; minimumLead: number; horizonDays: number }>(
      `SELECT mode,lifecycle,config_version::text AS "configVersion",
         minimum_lead_minutes AS "minimumLead",horizon_days AS "horizonDays"
       FROM public.tenant_config WHERE tenant_id=$1`, [context.tenantId]);
    const c = cfg.rows[0];
    if (c === undefined || c.lifecycle !== 'CONFIGURED') throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    const services = await enabledServices(context.tenantId);
    const session = await deps.pool.query<{ handling: string; aiState: string; presence: string; expiresAt: Date }>(
      `SELECT handling_state AS handling,ai_state AS "aiState",ai_presence AS presence,expires_at AS "expiresAt"
       FROM public.call_sessions WHERE tenant_id=$1 AND call_id=$2 AND expires_at>clock_timestamp()`,
      [context.tenantId, context.callId]);
    const s = session.rows[0];
    if (s === undefined) throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
    const handling = s.handling;
    const active = s.aiState === 'ACTIVE' && s.presence === 'CONNECTED';
    const gate = await deps.pool.query<{ state: string }>(`SELECT state FROM public.booking_gates WHERE tenant_id=$1`, [context.tenantId]);
    const gateOpen = (gate.rows[0]?.state ?? 'IDLE') === 'IDLE';
    const newBookingAllowed = booking !== undefined && active && handling === 'OPEN' && c.mode === 'CALENDAR' && gateOpen;
    // Context issues a signed UNKNOWN_SERVICE proof only for an empty enabled
    // catalogue in CALENDAR with no higher-priority mode/recovery reason.
    const now = nowOf(deps);
    const relayToken = newBookingAllowed && services.rows.length === 0
      ? issueRelayToken(deps, context, c.configVersion, 'UNKNOWN_SERVICE', now, s.expiresAt)
      : null;
    return { status: 200, body: {
      mode: c.mode, now: DateTime.fromJSDate(now).setZone('Europe/Warsaw').toISO(), timezone: 'Europe/Warsaw',
      config_version: c.configVersion,
      services: services.rows.map((v) => ({ id: v.id, name: v.name, duration_minutes: v.durationMinutes, enabled: true })),
      horizon_days: c.horizonDays, minimum_lead_minutes: c.minimumLead, handling_state: handling,
      new_booking_allowed: newBookingAllowed, relay_token: relayToken,
    } };
  });

  // ---- POST /tools/availability ----
  const availability = async (context: CallContext, body: unknown, serviceName?: string) => {
    if (booking === undefined) throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    const req = parseAvailabilityRequest(body);
    const state = await readAvailabilityState(deps.pool, context.tenantId, context.callId);
    if (state === null) throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
    if (state.lifecycle !== 'CONFIGURED') throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    // Primary conversation capability is checked before any Relay reason.
    if (state.handling === 'HANDLED') return { status: 200, body: { status: 'CALL_ALREADY_HANDLED' } };
    if (state.handling !== 'OPEN') return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
    if (state.aiState !== 'ACTIVE' || state.presence !== 'CONNECTED')
      return { status: 200, body: { status: 'PENDING_VERIFICATION' } };

    const now = nowOf(deps);
    if (state.mode === 'RELAY') return relayRequired('WORKSHOP_RELAY_MODE', null);
    if (state.gateState === 'RECOVERY_REQUIRED') return relayRequired('CALENDAR_RECOVERY_REQUIRED', null);
    if (state.gateState === 'BUSY') return { status: 200, body: { status: 'PENDING_VERIFICATION' } };

    // service_id=null means the catalogue service is not identified. A foreign
    // or missing non-null id is an indistinguishable 404; a disabled own
    // service is UNKNOWN_SERVICE with a signed proof. No Calendar read here.
    let service = null;
    if (serviceName !== undefined) service = await findNamedService(context.tenantId, serviceName);
    else if (req.serviceId !== null) {
      const { rows } = await deps.pool.query<{ id: string; durationMinutes: number; enabled: boolean }>(
        `SELECT id,duration_minutes AS "durationMinutes",enabled FROM public.services
         WHERE tenant_id=$1 AND id=$2`, [context.tenantId, req.serviceId]);
      service = rows[0];
      if (service === undefined) throw new ToolError(404, 'SERVICE_NOT_FOUND');
    }
    if (service === null || !service.enabled) {
      return relayRequired('UNKNOWN_SERVICE',
        issueRelayToken(deps, context, state.configVersion, 'UNKNOWN_SERVICE', now, state.expiresAt));
    }
    if (state.calendarRef === null || state.calendarProfileRef === null)
      throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');

    // Requested range must intersect the real bookable window (lead/horizon).
    const rangeStart = req.rangeStart.getTime(); const rangeEnd = req.rangeEnd.getTime();
    const localNow = DateTime.fromJSDate(now, { zone: SCHEDULING_TIMEZONE });
    if (!localNow.isValid) throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    const horizonEnd = localNow.startOf('day').plus({ days: state.horizonDays + 1 }).startOf('day').toMillis();
    const leadMs = now.getTime() + state.minimumLead * 60_000;
    const effectiveStart = Math.max(rangeStart, leadMs);
    const effectiveEnd = Math.min(rangeEnd, horizonEnd);
    if (effectiveStart >= effectiveEnd) {
      const field = rangeEnd <= leadMs ? 'range_end' : 'range_start';
      throw new ToolError(400, 'INVALID_REQUEST', { invalid_fields: [{ field, code: 'OUT_OF_RANGE' }] });
    }

    const schedule = parseStoredSchedule(state.schedule);
    const bufferMs = state.buffer * 60_000;
    let busy;
    try {
      busy = await booking.calendar.readBusy(
        { calendarRef: state.calendarRef, profileRef: state.calendarProfileRef },
        new Date(effectiveStart - bufferMs), new Date(effectiveEnd + bufferMs));
    } catch { busy = { status: 'UNAVAILABLE' as const }; }
    if (busy.status === 'UNAVAILABLE') {
      return relayRequired('CALENDAR_UNAVAILABLE',
        issueRelayToken(deps, context, state.configVersion, 'CALENDAR_UNAVAILABLE', now, state.expiresAt));
    }

    let found;
    try {
      found = findAvailableSlots({
        now, schedule, holidays: booking.holidays, closeOnPublicHolidays: state.closeOnHolidays,
        minimumLeadMinutes: state.minimumLead, horizonDays: state.horizonDays,
        slotStepMinutes: state.slotStep, bufferMinutes: state.buffer,
        durationMinutes: service.durationMinutes,
        busy: busy.busy.map((value) => ({ start: value.startAt, end: value.endAt })),
      });
    } catch (error: unknown) {
      if (error instanceof HolidayCoverageUnavailable || error instanceof InvalidScheduleInput)
        throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
      throw error;
    }

    const candidates = found.status === 'AVAILABLE'
      ? found.slots.filter((slot) => slot.start.getTime() >= rangeStart && slot.end.getTime() <= rangeEnd)
      : [];
    if (candidates.length === 0) {
      return { status: 200, body: { status: 'NO_SLOTS',
        relay_token: issueRelayToken(deps, context, state.configVersion, 'NO_SLOTS', now, state.expiresAt) } };
    }
    const selected = candidates.slice(0, req.limit);
    const truncated = candidates.length > req.limit;
    let slots;
    try {
      slots = selected.map((slot) => ({
        slot_id: booking.slotToken.issue({ tenantId: context.tenantId, callId: context.callId,
           serviceId: service.id, startAt: slot.start, endAt: slot.end, configVersion: state.configVersion },
          now, state.expiresAt),
        start_at: slot.start.toISOString(), end_at: slot.end.toISOString(),
      }));
    } catch { throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE'); }
    return { status: 200, body: { status: 'SLOTS_AVAILABLE', slots, truncated,
      next_range_start: truncated ? candidates[req.limit]!.start.toISOString() : null } };
  };
  if (booking !== undefined) handler('/tools/availability', TOOLS_BODY_LIMIT,
    (_request, body, context) => availability(context, body));

  const book = async (context: CallContext, body: unknown) => {
    if (booking === undefined) throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    // D-078: complete missing scan BEFORE any format check / external action / gate.
    const missing = scanMissing('bookings', body);
    if (missing.length > 0) toolsIncomplete(missing);
    const req0 = parseBookingRequest(body); // strict schema/format phase
    const req = { ...req0, contactPhoneRaw: normalizeContactPhone(req0.contactPhoneRaw) };

    const flags = await readTenantFlags(deps.pool, context.tenantId);
    if (flags === null) throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    if (!contactCountryAllowed(req.contactPhoneRaw, flags.allowedCountries))
      throw new ToolError(400, 'INVALID_REQUEST', { invalid_fields: [{ field: 'contact_phone', code: 'INVALID_FORMAT' }] });

    // slot token: signature/ownership/format first (403), expiry only safe lookup (STALE_SLOT)
    const now = nowOf(deps);
    const verification = booking.slotToken.verify(req.slotId, now);
    if (verification.status === 'INVALID') throw new ToolError(403, 'FORBIDDEN');
    const claims = verification.claims;
    if (claims.tenantId !== context.tenantId || claims.callId !== context.callId) throw new ToolError(403, 'FORBIDDEN');

    // R-05 §10: EXPIRED slot may only find an existing key; never insert.
    if (verification.status === 'EXPIRED') {
      const lookup = await booking.dispatchBooking.lookup({ tenantId: context.tenantId, callId: context.callId },
        { serviceId: claims.serviceId, startAt: claims.startAt, endAt: claims.endAt, configVersion: claims.configVersion });
      if (lookup?.status === 'DEPENDENCY_UNAVAILABLE') throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
      if (lookup?.status === 'CALL_CONTEXT_EXPIRED') throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
      if (lookup?.status === 'OPERATION_REPLAY') return replayResult(lookup);
      return { status: 200, body: { status: 'STALE_SLOT' } };
    }
    const content: CalendarEventContent = {
      title: `${req.vehicle.make} ${req.vehicle.model}`.trim(), details: req.problemDescription,
      customerName: req.clientName, contactPhone: req.contactPhoneRaw, vehicle: req.vehicle,
    };

    const permit = await deps.permitProvider();
    const result = await booking.dispatchBooking.execute({
      trusted: { tenantId: context.tenantId, callId: context.callId },
      slot: { serviceId: claims.serviceId, startAt: claims.startAt, endAt: claims.endAt, configVersion: claims.configVersion },
      content,
    }, permit);

    switch (result.status) {
      case 'COMPLETED': return { status: 200, body: { status: 'BOOKED', notification_status: result.notificationStatus } };
      case 'OPERATION_REPLAY':
        return replayResult(result);
      case 'STALE_SLOT': return { status: 200, body: { status: 'STALE_SLOT' } };
      case 'FAILED':
        // FAILED SLOT_CONFLICT/STALE_SLOT/CALENDAR.../REJECTED map to safe statuses
        if (result.resultCode === 'SLOT_CONFLICT') return { status: 200, body: { status: 'SLOT_CONFLICT' } };
        // A proven no-effect Calendar read failure is not silent and carries a
        // fresh signed CALENDAR_UNAVAILABLE proof for a Relay fallback.
        if (result.resultCode === 'CALENDAR_UNAVAILABLE_BEFORE_CREATE') {
          const session = await readSessionState(deps.pool, context.tenantId, context.callId);
          if (session === null) throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
          return { status: 200, body: { status: 'CALENDAR_UNAVAILABLE_BEFORE_CREATE',
            relay_token: issueRelayToken(deps, context, flags.configVersion, 'CALENDAR_UNAVAILABLE', now, session.expiresAt) } };
        }
        return { status: 200, body: { status: 'BOOKING_FAILED' } };
      case 'UNCERTAIN': return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
      case 'PENDING_VERIFICATION': return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
      case 'CALL_ALREADY_HANDLED': return { status: 200, body: { status: 'CALL_ALREADY_HANDLED' } };
      case 'CALL_NOT_ACTIVE': throw new ToolError(409, 'CALL_NOT_ACTIVE');
      case 'CALL_CONTEXT_EXPIRED': throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
      case 'TENANT_NOT_SERVICEABLE': throw new ToolError(409, 'TENANT_NOT_SERVICEABLE');
      case 'SERVICE_NOT_FOUND': throw new ToolError(404, 'SERVICE_NOT_FOUND');
      case 'NOT_DISPATCHED': return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
      default: return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
    }
  };
  if (booking !== undefined) handler('/tools/bookings', TOOLS_BODY_LIMIT, (_request, body, context) => book(context, body));

  // ---- POST /tools/relay ----
  const runRelay = async (dispatchRelay: DispatchRelay, body: unknown, context: CallContext) => {
    // D-078: full missing scan first; missing intent is NOT added to missing list.
    const missing = scanMissing('relay', body);
    if (missing.length > 0) toolsIncomplete(missing);
    const req0 = parseRelayRequest(body);
    const req = { ...req0, contactPhoneRaw: normalizeContactPhone(req0.contactPhoneRaw) };

    const flags = await readTenantFlags(deps.pool, context.tenantId);
    if (flags === null) throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    if (!contactCountryAllowed(req.contactPhoneRaw, flags.allowedCountries))
      throw new ToolError(400, 'INVALID_REQUEST', { invalid_fields: [{ field: 'contact_phone', code: 'INVALID_FORMAT' }] });

    const now = nowOf(deps);
    // R-05 §9/§10: a present token is authenticated (signature/ownership) before
    // any stable-key lookup, so tampered/foreign proofs are always 403. Freshness
    // (expiry/config_version) is checked only after lookup finds no operation.
    let proof: ReturnType<typeof deps.relayToken.verify> | null = null;
    if (req.relayToken !== null) {
      proof = deps.relayToken.verify(req.relayToken, now);
      if (proof.status === 'INVALID') throw new ToolError(403, 'FORBIDDEN');
      if (proof.claims.tenantId !== context.tenantId || proof.claims.callId !== context.callId)
        throw new ToolError(403, 'FORBIDDEN');
    }

    // R-05 §10: an existing stable RELAY key is found before any freshness
    // check, so a repeat with a stale/missing proof still returns the original
    // technical result. Lookup never creates an operation intent.
    const lookup = await dispatchRelay.lookup({ tenantId: context.tenantId, callId: context.callId });
    if (lookup?.status === 'DEPENDENCY_UNAVAILABLE') throw new ToolError(503, 'DEPENDENCY_UNAVAILABLE');
    if (lookup?.status === 'CALL_CONTEXT_EXPIRED') throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
    if (lookup?.status === 'OPERATION_REPLAY') return replayResult(lookup);

    const session = await readSessionState(deps.pool, context.tenantId, context.callId);
    if (session === null) throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
    if (session.handling === 'HANDLED') return { status: 200, body: { status: 'CALL_ALREADY_HANDLED' } };
    if (session.handling !== 'OPEN') return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
    if (session.aiState !== 'ACTIVE' || session.presence !== 'CONNECTED') throw new ToolError(409, 'CALL_NOT_ACTIVE');

    // Canonical reason order (R-05 §9): intent -> mode -> recovery -> signed
    // dynamic proof. The last three reasons are never synthesized from text.
    let reason: RelaySmsReason;
    if (req.intent === 'RESCHEDULE_REQUEST') reason = 'RESCHEDULE_REQUEST';
    else if (req.intent === 'CANCEL_REQUEST') reason = 'CANCEL_REQUEST';
    else if (flags.mode === 'RELAY') reason = 'WORKSHOP_RELAY_MODE';
    else if (flags.gateState === 'RECOVERY_REQUIRED') reason = 'CALENDAR_RECOVERY_REQUIRED';
    else if (flags.gateState === 'BUSY') return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
    else {
      if (proof === null) throw new ToolError(409, 'RELAY_CONTEXT_REQUIRED');
      // A config change invalidates the prior reason; a fresh availability proof
      // is required. A stale token is not a new classification.
      if (proof.claims.configVersion !== flags.configVersion) throw new ToolError(409, 'RELAY_CONTEXT_REQUIRED');
      if (proof.status === 'EXPIRED') throw new ToolError(409, 'RELAY_CONTEXT_REQUIRED');
      reason = proof.claims.reason;
    }

    const preferredText = req.preferredTime.kind === 'REQUEST' ? req.preferredTime.text : null;
    const rendered = checkSmsBody(renderRelay({ intent: req.intent, reason, clientName: req.clientName,
      contactPhone: req.contactPhoneRaw, vehicleMake: req.vehicle.make, vehicleModel: req.vehicle.model,
      problemDescription: req.problemDescription, preferredTimeText: preferredText }));
    if (rendered.status === 'TOO_LONG')
      throw new ToolError(400, 'INVALID_REQUEST', { invalid_fields: [{ field: '$', code: 'MESSAGE_TOO_LONG' }] });

    const permit = await deps.permitProvider();
    const result = await dispatchRelay.execute({ trusted: { tenantId: context.tenantId, callId: context.callId }, body: rendered.body }, permit);

    switch (result.status) {
      case 'COMPLETED': return { status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', reason, visit_confirmed: false } };
      case 'OPERATION_REPLAY':
        return replayResult(result);
      case 'FAILED': return { status: 200, body: { status: 'RELAY_FAILED' } };
      // UNKNOWN is NOT RELAY_FAILED; never retry blindly.
      case 'UNCERTAIN': return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
      case 'PENDING_VERIFICATION': return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
      case 'CALL_ALREADY_HANDLED': return { status: 200, body: { status: 'CALL_ALREADY_HANDLED' } };
      case 'CALL_NOT_ACTIVE': throw new ToolError(409, 'CALL_NOT_ACTIVE');
      case 'CALL_CONTEXT_EXPIRED': throw new ToolError(410, 'CALL_CONTEXT_EXPIRED');
      case 'TENANT_NOT_SERVICEABLE': throw new ToolError(409, 'TENANT_NOT_SERVICEABLE');
      case 'NOT_DISPATCHED': return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
      default: return { status: 200, body: { status: 'PENDING_VERIFICATION' } };
    }
  };
  const relay = (context: CallContext, body: unknown) => runRelay(deps.dispatchRelay, body, context);
  handler('/tools/relay', TOOLS_BODY_LIMIT, (_request, body, context) => relay(context, body));

  const timeoutDispatch = deps.stagingRelayTimeout;
  if (timeoutDispatch !== undefined) {
    handler('/tools/staging/relay-timeout', TOOLS_BODY_LIMIT,
      (_request, body, context) => runRelay(timeoutDispatch, body, context));
  }

  if (deps.stagingRelayReplay === true) {
    handler('/tools/staging/relay-replay', TOOLS_BODY_LIMIT, async (request, body, context) => {
      const { authorization, sipCorrelation } = transportOf(request);
      if (authorization === null || sipCorrelation === undefined) throw new ToolError(401, 'UNAUTHORIZED');
      const result = await runRelay(deps.dispatchRelay, body, context);
      const accepted = result.body as { status?: unknown };
      if (result.status !== 200 || accepted.status !== 'RELAY_ACCEPTED_BY_PROVIDER') return result;

      // Re-enter the actual HTTP route with the same trusted SIP binding. The destination
      // is fixed to this listener; no host, URL or extra headers are copied from the caller.
      let replayCheck = 'NOT_VERIFIED';
      try {
        const replay = await fetch(`http://127.0.0.1:${request.socket.localPort}/tools/relay`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3_000),
          headers: { authorization, 'x-gloso-probe-correlation': sipCorrelation, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const outcome = await replay.json() as { status?: unknown; operation_kind?: unknown; operation_status?: unknown };
        if (replay.status === 200 && outcome.status === 'OPERATION_REPLAY'
          && outcome.operation_kind === 'RELAY_SMS' && outcome.operation_status === 'COMPLETED') {
          replayCheck = 'OPERATION_REPLAY';
        }
      } catch { /* The original provider acceptance still stands. */ }
      return { status: 200, body: { ...accepted, replay_check: replayCheck } };
    });
  }

  return { router, availability, book, relay };
}
