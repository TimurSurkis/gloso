import { Router } from 'express';
import { z } from 'zod';
import { mockProviderAiRef, mockProviderCallRef } from '../infrastructure/mock-call-lifecycle-port.js';
import type { EncryptionPermit } from '../modules/audit/application/ports.js';
import type { AdmitCall } from '../modules/calls/application/admit-call.js';
import type { ApplyAiFacts, TrustedCallIdentity } from '../modules/calls/application/apply-ai-facts.js';
import { AdmissionError } from '../modules/calls/domain/admission.js';
import type { AdmissionResult } from '../modules/calls/domain/admission.js';
import { CallLifecycleError } from '../modules/calls/domain/lifecycle.js';
import type { CallLifecycleBinding } from '../modules/calls/domain/lifecycle.js';
import { tenantIdSchema } from '../modules/tenants/application/validation.js';
import { authenticateBearer } from './admin-auth.js';
import { AdminRateLimits, readAdminJson, rejectAdminQuery, TransportError } from './admin-transport.js';

const instant = z.iso.datetime({ precision: 3 }).transform((value) => new Date(value));
const refs = { provider_call_ref: mockProviderCallRef, provider_ai_ref: mockProviderAiRef };
const admitBody = z.strictObject({ ...refs, tenant_id: tenantIdSchema, occurred_at: instant });
const eventRefs = { ...refs, call_id: tenantIdSchema };
const connectedBody = z.strictObject({ ...eventRefs, started_at: instant });
const completeBody = z.discriminatedUnion('presence', [
  z.strictObject({ ...eventRefs, presence: z.literal('CONNECTED'), started_at: instant, ended_at: instant.nullable(),
    ai_seconds: z.number().nonnegative().max(60 * 2_147_483_647).nullable() }),
  z.strictObject({ ...eventRefs, presence: z.enum(['UNKNOWN', 'NOT_CONNECTED']), ended_at: instant.nullable() }),
]);

export interface MockCallEventsDependencies {
  readonly admit: AdmitCall;
  readonly apply: ApplyAiFacts;
  readonly resolve: (callId: string, binding: CallLifecycleBinding) => Promise<TrustedCallIdentity | null>;
  readonly reserve: () => Promise<EncryptionPermit>;
}

function bindingOf(refs: { provider_call_ref: string; provider_ai_ref: string }): CallLifecycleBinding {
  return { profileRef: 'mock', callRef: refs.provider_call_ref, aiRef: refs.provider_ai_ref };
}

function admissionView(result: Exclude<AdmissionResult, { status: 'DEPENDENCY_UNAVAILABLE' }>) {
  switch (result.status) {
    case 'ADMITTED': return { status: result.status, call_id: result.callId,
      expires_at: result.expiresAt.toISOString(), ai_deadline_at: result.aiDeadlineAt.toISOString() };
    case 'ADMISSION_REPLAY': return { status: result.status, call_id: result.callId,
      expires_at: result.expiresAt.toISOString(), ai_state: result.aiState };
    case 'REJECTED': return { status: result.status, reason: result.reason, call_id: result.callId };
  }
}

/** Separate mock-provider transport. Tools credentials and model arguments
 * cannot supply lifecycle identity. The session binding is resolved server-side. */
export function mockCallEventRoutes(token: string, deps: MockCallEventsDependencies, isReady: () => boolean,
  reportError: () => void): Router {
  const router = Router({ caseSensitive: true, strict: true });
  const limits = new AdminRateLimits();
  router.all(['/admit', '/connected', '/complete'], async (request, response) => {
    const count = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization').length;
    const authenticated = count === 1 && authenticateBearer(request.headers.authorization, [token]);
    const retry = limits.take(authenticated, request.socket.remoteAddress ?? 'unknown');
    if (retry !== null) {
      response.set('Retry-After', String(retry)).set('Connection', 'close').status(429).json({ code: 'RATE_LIMITED' }); return;
    }
    if (!authenticated) { response.set('Connection', 'close').status(401).json({ code: 'UNAUTHORIZED' }); return; }
    if (request.method !== 'POST') { response.set('Allow', 'POST').status(405).json({ code: 'METHOD_NOT_ALLOWED' }); return; }
    if (!isReady()) { response.set('Connection', 'close').status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' }); return; }
    try {
      rejectAdminQuery(request);
      const body = await readAdminJson(request, 2048);
      if (request.path === '/admit') {
        const event = admitBody.parse(body);
        const binding = bindingOf(event);
        const result = await deps.admit.execute({ tenantId: event.tenant_id, providerProfileRef: binding.profileRef,
          providerIncomingIdentity: binding.callRef }, { binding, occurredAt: event.occurred_at });
        if (result.status === 'DEPENDENCY_UNAVAILABLE') response.status(503).json({ code: result.status });
        else response.json(admissionView(result));
        return;
      }

      const { callId, binding, fact } = readLifecycleEvent(request.path === '/connected', body);
      const identity = await deps.resolve(callId, binding);
      if (identity === null) { response.status(404).json({ code: 'CALL_UNAVAILABLE' }); return; }
      const result = await deps.apply.execute(identity, fact, await deps.reserve(), binding);
      if (result.status === 'CALL_UNAVAILABLE' || result.status === 'REJECTED') {
        response.status(404).json({ code: 'CALL_UNAVAILABLE' }); return;
      }
      response.status(result.status === 'FINAL_CONFLICT' ? 409 : 200).json({ status: result.status });
    } catch (error: unknown) {
      if (error instanceof TransportError) {
        response.set('Connection', 'close').status(error.status).json({ code: error.code }); return;
      }
      if (error instanceof AdmissionError && error.code === 'ADMISSION_STALE') {
        response.status(400).json({ code: 'ADMISSION_STALE' }); return;
      }
      if (error instanceof z.ZodError || (error instanceof CallLifecycleError && error.code === 'CALL_FACTS_INVALID')) {
        response.status(400).json({ code: 'INVALID_REQUEST' }); return;
      }
      reportError();
      response.status(503).json({ code: 'DEPENDENCY_UNAVAILABLE' });
    }
  });
  return router;
}

function readLifecycleEvent(connected: boolean, body: unknown) {
  if (connected) {
    const event = connectedBody.parse(body);
    return { callId: event.call_id, binding: bindingOf(event), fact: { type: 'CONNECTED', startedAt: event.started_at } };
  }
  const event = completeBody.parse(body);
  const completion = { type: 'ENDED', presence: event.presence, endedAt: event.ended_at };
  const fact = event.presence === 'CONNECTED'
    ? { ...completion, startedAt: event.started_at, aiSeconds: event.ai_seconds } : completion;
  return { callId: event.call_id, binding: bindingOf(event), fact };
}
