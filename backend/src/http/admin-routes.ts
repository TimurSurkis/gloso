import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { TenantCreated } from '../modules/tenants/application/create-tenant.js';
import type { PilotActivation, AdmissionUpdate } from '../modules/access/application/manage-pilot.js';
import { tenantIdSchema, expectedVersionSchema } from '../modules/tenants/application/validation.js';
import { tenantViewSchema } from '../modules/tenants/application/tenant-view.js';
import { TenantAdminError } from '../modules/tenants/domain/tenant.js';
import { TenantInputError } from '../modules/tenants/application/input-error.js';
import { readAdminJson, readAdminListQuery, rejectAdminQuery, TransportError } from './admin-transport.js';
import { RecoveryRateLimits } from './admin-transport.js';
import { auditPageSchema, operationPageSchema } from '../shared/application/admin-records.js';
import { tenantStatusSchema } from '../modules/access/application/tenant-status.js';
import { RecoveryError } from '../modules/bookings/domain/recovery.js';
import type { RecoveryGateView } from '../modules/bookings/domain/recovery.js';
import { recoveryCheckDtoSchema, recoveryResolveDtoSchema } from '../modules/bookings/application/recover-booking.js';
import type { RecoveryCheckResult, RecoveryResolved } from '../modules/bookings/domain/recovery.js';

export interface AdminActions {
  create(header: unknown, body: unknown): Promise<TenantCreated>;
  read(id: unknown): Promise<unknown>;
  activate(id: unknown, body: unknown): Promise<PilotActivation>;
  setPaused(id: unknown, body: unknown): Promise<AdmissionUpdate>;
  patch(id: unknown, body: unknown): Promise<unknown>;
  replaceServices(id: unknown, body: unknown): Promise<unknown>;
  replaceSchedule(id: unknown, body: unknown): Promise<unknown>;
  operations(id: unknown, query: unknown): Promise<unknown>;
  audits(id: unknown, query: unknown): Promise<unknown>;
  status(id: unknown): Promise<unknown>;
  recoveryCheck(id: unknown, body: unknown): Promise<RecoveryCheckResult>;
  recoveryResolve(id: unknown, body: unknown): Promise<RecoveryResolved>;
}
const createdSchema = z.object({ status: z.enum(['CREATED', 'CREATE_REPLAY']), tenant_id: tenantIdSchema }).strict();
const pauseSchema = z.object({ tenant_id: tenantIdSchema, config_version: expectedVersionSchema, paused: z.boolean() }).strict();
const instant = z.string().refine((value) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const activationSchema = z.object({ status: z.enum(['ACTIVATED', 'ALREADY_ACTIVATED']), tenant_id: tenantIdSchema,
  config_version: expectedVersionSchema, pilot: z.object({ activated_at: instant, ends_at: instant, minutes_limit: z.literal(40),
    used_minutes: expectedVersionSchema, usage_unresolved: z.boolean() }).strict() }).strict();

function output<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
  return result.data;
}

class RateLimitError extends Error {
  constructor(readonly retry: number) { super('RATE_LIMITED'); this.name = 'RateLimitError'; }
}

function recoveryGateDto(gate: RecoveryGateView) {
  return { state: gate.state, owner_version: gate.ownerVersion, operation_id: gate.operationId };
}

function recoveryCheckDto(result: RecoveryCheckResult): unknown {
  if (result.status === 'NOT_REQUIRED') return { status: result.status,
    gate: recoveryGateDto(result.gate), check: null };
  return { status: result.status, gate: recoveryGateDto(result.gate),
    check: { check_id: result.check.checkId, observation: result.check.observation,
      eligible_outcome: result.check.eligibleOutcome, valid_until: result.check.validUntil } };
}

function respondError(response: Response, error: unknown, report: () => void): void {
  if (response.headersSent || response.destroyed) return;
  if (error instanceof RateLimitError) {
    response.set('Retry-After', String(error.retry)).set('Connection', 'close').status(429).json({ code: 'RATE_LIMITED' }); return;
  }
  if (error instanceof RecoveryError) {
    const status = error.code === 'INVALID_REQUEST' ? 400 : error.code === 'TENANT_NOT_FOUND' ? 404
      : error.code === 'DEPENDENCY_UNAVAILABLE' ? 503 : 409;
    const body = error.gate === undefined ? { code: error.code }
      : { code: error.code, gate: recoveryGateDto(error.gate) };
    response.status(status).json(body); return;
  }
  if (error instanceof TransportError) {
    response.set('Connection', 'close').status(error.status).json(error.code === 'INVALID_REQUEST'
      ? { code: error.code, invalid_fields: [{ field: error.field, code: error.fieldCode }] } : { code: error.code }); return;
  }
  if (error instanceof TenantAdminError) {
    if (error.code === 'CONFIG_VERSION_CONFLICT' && !expectedVersionSchema.safeParse(error.configVersion).success) {
      response.status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' }); return;
    }
    const status = error.code === 'INVALID_REQUEST' || error.code === 'IDEMPOTENCY_KEY_REQUIRED' || error.code === 'INVALID_CURSOR' ? 400
      : error.code === 'TENANT_NOT_FOUND' || error.code === 'SERVICE_NOT_FOUND' ? 404 : error.code === 'DEPENDENCY_UNAVAILABLE' ? 503 : 409;
    const body = error instanceof TenantInputError ? { code: error.code, invalid_fields: error.invalidFields }
      : error.code === 'INVALID_REQUEST' ? { code: error.code, invalid_fields: [{ field: '$', code: 'INVALID_FORMAT' }] }
      : error.code === 'CONFIG_VERSION_CONFLICT' ? { code: error.code, config_version: error.configVersion } : { code: error.code };
    response.status(status).json(body); return;
  }
  report(); response.status(500).json({ code: 'INTERNAL_ERROR' });
}

export function adminRoutes(actions: AdminActions, isReady: () => boolean, report: () => void): Router {
  const router = Router({ caseSensitive: true, strict: true });
  const recoveryLimits = new RecoveryRateLimits();
  const route = (path: string, method: string | readonly string[], bodyLimit: number | null,
    run: (request: Request, body: unknown) => Promise<{ status: number; body: unknown }>, list = false) => {
    router.all(path, async (request, response) => {
      const methods = typeof method === 'string' ? [method] : method;
      if (!methods.includes(request.method)) { response.set('Allow', methods.join(', ')).status(405).json({ code: 'METHOD_NOT_ALLOWED' }); return; }
      if (!isReady()) { response.status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' }); return; }
      const timer = setTimeout(() => {
        if (!response.headersSent && !response.destroyed) response.set('Connection', 'close').status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' });
      }, 30_000); timer.unref();
      try {
        if (!list) rejectAdminQuery(request);
        const limit = request.method === 'GET' ? null : bodyLimit;
        if (limit === null && (request.headers['transfer-encoding'] !== undefined
          || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0'))) {
          throw new TransportError(400, 'INVALID_REQUEST', 'body', 'INVALID_TYPE');
        }
        const body = limit === null ? undefined : await readAdminJson(request, limit);
        if (!isReady()) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
        const result = await run(request, body);
        if (!response.headersSent && !response.destroyed) response.status(result.status).json(result.body);
      } catch (error: unknown) { respondError(response, error, report); }
      finally { clearTimeout(timer); }
    });
  };
  route('/tenants', 'POST', 512 * 1024, async (request, body) => {
    const count = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'idempotency-key').length;
    if (count > 1) throw new TransportError(400, 'INVALID_REQUEST', 'headers', 'INVALID_FORMAT');
    const result = await actions.create(request.headers['idempotency-key'], body);
    return { status: result.status === 'CREATED' ? 201 : 200, body: output(createdSchema, { status: result.status, tenant_id: result.tenantId }) };
  });
  route('/tenants/:id/status', 'GET', null, async (request) => ({ status: 200,
    body: output(tenantStatusSchema, await actions.status(request.params['id'])) }));
  route('/tenants/:id', ['GET', 'PATCH'], 512 * 1024, async (request, body) => ({ status: 200,
    body: output(tenantViewSchema, request.method === 'GET' ? await actions.read(request.params['id']) : await actions.patch(request.params['id'], body)) }));
  route('/tenants/:id/services', 'PUT', 512 * 1024, async (request, body) => ({ status: 200,
    body: output(tenantViewSchema, await actions.replaceServices(request.params['id'], body)) }));
  route('/tenants/:id/schedule', 'PUT', 512 * 1024, async (request, body) => ({ status: 200,
    body: output(tenantViewSchema, await actions.replaceSchedule(request.params['id'], body)) }));
  route('/tenants/:id/operations', 'GET', null, async (request) => ({ status: 200,
    body: output(operationPageSchema, await actions.operations(request.params['id'], readAdminListQuery(request))) }), true);
  route('/tenants/:id/audits', 'GET', null, async (request) => ({ status: 200,
    body: output(auditPageSchema, await actions.audits(request.params['id'], readAdminListQuery(request))) }), true);
  route('/tenants/:id/pilot/activate', 'POST', 2048, async (request, body) => {
    const result = await actions.activate(request.params['id'], body);
    return { status: 200, body: output(activationSchema, { status: result.status, tenant_id: result.tenantId, config_version: result.configVersion,
      pilot: { activated_at: result.pilot.activatedAt.toISOString(), ends_at: result.pilot.endsAt.toISOString(),
        minutes_limit: result.pilot.minutesLimit, used_minutes: result.pilot.usedMinutes, usage_unresolved: result.pilot.usageUnresolved } }) };
  });
  route('/tenants/:id/admission', 'PUT', 2048, async (request, body) => {
    const result = await actions.setPaused(request.params['id'], body);
    return { status: 200, body: output(pauseSchema, { tenant_id: result.tenantId, config_version: result.configVersion, paused: result.paused }) };
  });
  route('/tenants/:id/recovery/check', 'POST', 2048, async (request, body) => {
    const retry = recoveryLimits.take(String(request.params['id']));
    if (retry !== null) throw new RateLimitError(retry);
    const result = await actions.recoveryCheck(request.params['id'], body);
    return { status: 200, body: output(recoveryCheckDtoSchema, recoveryCheckDto(result)) };
  });
  route('/tenants/:id/recovery/resolve', 'POST', 2048, async (request, body) => {
    const retry = recoveryLimits.take(String(request.params['id']));
    if (retry !== null) throw new RateLimitError(retry);
    const result = await actions.recoveryResolve(request.params['id'], body);
    return { status: 200, body: output(recoveryResolveDtoSchema, { status: result.status,
      operation_id: result.operationId, outcome: result.outcome, gate: recoveryGateDto(result.gate) }) };
  });
  return router;
}
