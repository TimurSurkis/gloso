import { z } from 'zod';
import { expectedVersionSchema, tenantIdSchema } from '../../tenants/application/validation.js';
import type { EncryptionPermit } from '../../audit/application/ports.js';
import { CALENDAR_PROTOCOL } from '../domain/calendar-port.js';
import type { CalendarPort } from '../domain/calendar-port.js';
import { RecoveryError } from '../domain/recovery.js';
import type { RecoveryCheckResult, RecoveryCheckView, RecoveryGateView, RecoveryOutcome,
  RecoveryResolved } from '../domain/recovery.js';

/**
 * Internal Admin recovery coordinator (R-03 §9–§10). `check` performs at most
 * one read-only inspection outside any SQL transaction and stores a short-lived
 * observation; it never releases a gate. `resolve` consumes the one-shot check
 * and applies the single evidenced outcome under the common tenant lock order.
 * No provider HTTP runs inside a database transaction and no second Calendar
 * insert is ever issued here.
 */

export interface RecoveryCheckInput {
  readonly ownerVersion: string;
  readonly operationId: string | null;
}

export interface RecoveryResolveInput {
  readonly ownerVersion: string;
  readonly operationId: string;
  readonly checkId: string;
  readonly outcome: RecoveryOutcome;
}

/** Everything needed to inspect the original operation after `beginCheck`
 * committed. It is not a dispatch right: the operation is already UNCERTAIN. */
export interface RecoveryInspection {
  readonly gateVersion: string;
  readonly operationId: string;
  readonly callId: string;
  readonly calendarRef: string;
  readonly providerProfileRef: string;
  readonly externalRef: string;
  readonly operationOwnerVersion: string;
}

export type RecoveryBeginResult =
  | { readonly status: 'NOT_REQUIRED'; readonly gate: RecoveryGateView }
  | { readonly status: 'CHECKED'; readonly gate: RecoveryGateView; readonly check: RecoveryCheckView }
  | { readonly status: 'READY'; readonly gate: RecoveryGateView; readonly inspection: RecoveryInspection }
  | { readonly status: 'REFUSED'; readonly code: 'RECOVERY_VERSION_CONFLICT' | 'RECOVERY_REFERENCES_EXPIRED'
      | 'OPERATION_IN_PROGRESS'; readonly gate: RecoveryGateView }
  | { readonly status: 'TENANT_NOT_FOUND' }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };

export type RecoveryFinishResult =
  | { readonly status: 'CHECKED'; readonly gate: RecoveryGateView; readonly check: RecoveryCheckView }
  | { readonly status: 'REFUSED'; readonly code: 'RECOVERY_VERSION_CONFLICT' | 'RECOVERY_REFERENCES_EXPIRED';
      readonly gate: RecoveryGateView }
  | { readonly status: 'TENANT_NOT_FOUND' }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };

/** One unexpired unfinished BOOKING operation on a recovery gate, for the
 * read-only post-restart reconciliation pass. Contains no PII. */
export interface RecoveryUnfinished {
  readonly tenantId: string;
  readonly callId: string;
  readonly operationId: string;
  readonly gateState: 'BUSY' | 'RECOVERY_REQUIRED';
  readonly ownerVersion: string;
  readonly leaseUntil: string | null;
  readonly operationExpiresAt: string;
}

export type RecoveryResolveRepositoryResult =
  | RecoveryResolved
  | { readonly status: 'REFUSED'; readonly code: 'RECOVERY_VERSION_CONFLICT' | 'RECOVERY_REFERENCES_EXPIRED'
      | 'RECOVERY_EVIDENCE_REQUIRED' | 'RECOVERY_CHECK_EXPIRED'; readonly gate: RecoveryGateView }
  | { readonly status: 'TENANT_NOT_FOUND' }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };

export interface RecoveryRepository {
  beginCheck(tenantId: string, input: RecoveryCheckInput): Promise<RecoveryBeginResult>;
  /** Stores the observation only after rechecking version/operation/expiry. */
  finishCheck(tenantId: string, inspection: RecoveryInspection,
    observation: RecoveryCheckView['observation']): Promise<RecoveryFinishResult>;
  resolve(tenantId: string, input: RecoveryResolveInput, permit: EncryptionPermit): Promise<RecoveryResolveRepositoryResult>;
  /** Non-locking hint read of the current safe gate projection. */
  currentGate(tenantId: string): Promise<RecoveryGateView | null>;
  /** One snapshot of unexpired unfinished BOOKING operations (restart pass). */
  listUnfinished(): Promise<readonly RecoveryUnfinished[]>;
}

const checkSchema = z.object({ owner_version: expectedVersionSchema,
  operation_id: tenantIdSchema.nullable() }).strict();
const resolveSchema = z.object({ owner_version: expectedVersionSchema, operation_id: tenantIdSchema,
  check_id: tenantIdSchema, outcome: z.enum(['CONFIRMED_CREATED', 'CONFIRMED_NOT_CREATED']) }).strict();

/** Closed HTTP DTOs from R-03 §10; no event id, calendar reference, token,
 * check evidence or event content is ever added to these shapes. */
const instant = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
export const recoveryGateDtoSchema = z.object({ state: z.enum(['IDLE', 'BUSY', 'RECOVERY_REQUIRED']),
  owner_version: expectedVersionSchema, operation_id: tenantIdSchema.nullable() }).strict();
export const recoveryCheckDtoSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('NOT_REQUIRED'), gate: recoveryGateDtoSchema, check: z.null() }).strict(),
  z.object({ status: z.literal('CHECKED'), gate: recoveryGateDtoSchema,
    check: z.object({ check_id: tenantIdSchema,
      observation: z.enum(['MATCHED', 'NEVER_AUTHORIZED', 'TERMINAL_NO_CREATE', 'NOT_FOUND', 'MISMATCH', 'UNAVAILABLE']),
      eligible_outcome: z.enum(['CONFIRMED_CREATED', 'CONFIRMED_NOT_CREATED']).nullable(),
      valid_until: instant }).strict() }).strict(),
]);
export const recoveryResolveDtoSchema = z.object({ status: z.literal('RESOLVED'), operation_id: tenantIdSchema,
  outcome: z.enum(['CONFIRMED_CREATED', 'CONFIRMED_NOT_CREATED']), gate: recoveryGateDtoSchema }).strict();

function parseTenant(tenantId: unknown): string {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw new RecoveryError('INVALID_REQUEST');
  return parsed.data;
}

function refuse(result: { readonly code: string; readonly gate?: RecoveryGateView }): never {
  throw new RecoveryError(result.code as RecoveryError['code'], result.gate);
}

export class CheckRecovery {
  constructor(private readonly repository: RecoveryRepository, private readonly calendar: CalendarPort) {}

  async execute(tenantId: unknown, body: unknown): Promise<RecoveryCheckResult> {
    const id = parseTenant(tenantId);
    const parsed = checkSchema.safeParse(body);
    if (!parsed.success) throw new RecoveryError('INVALID_REQUEST');
    const input: RecoveryCheckInput = { ownerVersion: parsed.data.owner_version,
      operationId: parsed.data.operation_id };
    const begin = await this.repository.beginCheck(id, input);
    if (begin.status === 'NOT_REQUIRED') return { status: 'NOT_REQUIRED', gate: begin.gate, check: null };
    if (begin.status === 'CHECKED') return { status: 'CHECKED', gate: begin.gate, check: begin.check };
    if (begin.status === 'REFUSED') refuse(begin);
    if (begin.status === 'TENANT_NOT_FOUND') throw new RecoveryError('TENANT_NOT_FOUND');
    if (begin.status === 'DEPENDENCY_UNAVAILABLE') throw new RecoveryError('DEPENDENCY_UNAVAILABLE');

    // Read-only provider call, strictly outside the tenant transaction. The
    // original calendar/profile/event id and marker come from the operation.
    let observation: RecoveryCheckView['observation'];
    try {
      const inspected = await this.calendar.inspectEvent(
        { calendarRef: begin.inspection.calendarRef, profileRef: begin.inspection.providerProfileRef },
        begin.inspection.externalRef,
        { glosoProtocol: CALENDAR_PROTOCOL, glosoOperation: begin.inspection.operationId });
      observation = inspected.status;
    } catch { observation = 'UNAVAILABLE'; }

    const finish = await this.repository.finishCheck(id, begin.inspection, observation);
    if (finish.status === 'CHECKED') return { status: 'CHECKED', gate: finish.gate, check: finish.check };
    if (finish.status === 'REFUSED') refuse(finish);
    if (finish.status === 'TENANT_NOT_FOUND') throw new RecoveryError('TENANT_NOT_FOUND');
    throw new RecoveryError('DEPENDENCY_UNAVAILABLE');
  }
}

export class ResolveRecovery {
  constructor(private readonly repository: RecoveryRepository) {}

  async execute(tenantId: unknown, body: unknown, permit: EncryptionPermit): Promise<RecoveryResolved> {
    const id = parseTenant(tenantId);
    const parsed = resolveSchema.safeParse(body);
    if (!parsed.success) throw new RecoveryError('INVALID_REQUEST');
    const result = await this.repository.resolve(id, { ownerVersion: parsed.data.owner_version,
      operationId: parsed.data.operation_id, checkId: parsed.data.check_id,
      outcome: parsed.data.outcome }, permit);
    if (result.status === 'RESOLVED') return result;
    if (result.status === 'REFUSED') refuse(result);
    if (result.status === 'TENANT_NOT_FOUND') throw new RecoveryError('TENANT_NOT_FOUND');
    throw new RecoveryError('DEPENDENCY_UNAVAILABLE');
  }
}
