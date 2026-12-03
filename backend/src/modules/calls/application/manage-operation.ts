import { z } from 'zod';
import { expectedVersionSchema, tenantIdSchema } from '../../tenants/application/validation.js';
import type { EncryptionPermit } from '../../audit/application/ports.js';
import { OperationError, validOperationClaim, validOutcome } from '../domain/operation.js';
import type { AuthorizeResult, ClaimResult, FinalizeResult, OperationClaim, OperationOutcomeInput,
  TrustedOperationContext } from '../domain/operation.js';

/**
 * Internal single-operation workflow (R-01 §6, R-03 §9). No HTTP route and no
 * provider call lives here: a verified CallContextResolver must supply the
 * trusted tenant/call binding, and a dispatch-capable adapter runs the external
 * request between `claim` and `finalize`. Input shape validation is not proof
 * of authenticity, slot ownership or provider finality.
 */

const contextSchema = z.object({ tenantId: tenantIdSchema, callId: tenantIdSchema }).strict();
const bookingClaimSchema = z.object({ kind: z.literal('BOOKING'), serviceId: tenantIdSchema,
  startAt: z.date(), endAt: z.date(), configVersion: expectedVersionSchema }).strict();
const relayClaimSchema = z.object({ kind: z.literal('RELAY_SMS') }).strict();
const bookingSmsClaimSchema = z.object({ kind: z.literal('BOOKING_SMS'), parentOperationId: tenantIdSchema }).strict();
const claimSchema = z.union([bookingClaimSchema, relayClaimSchema, bookingSmsClaimSchema]);
const authorizeSchema = z.object({ operationId: tenantIdSchema, ownerToken: tenantIdSchema,
  ownerVersion: expectedVersionSchema, configVersion: expectedVersionSchema.optional() }).strict();
const smsRetrySchema = authorizeSchema.omit({ configVersion: true }).extend({
  dispatchAttempt: z.union([z.literal(1), z.literal(2)]),
  previousOutcome: z.literal('REJECTED_TRANSIENT_NO_ACCEPT'),
});
const resultCodeSchema = z.enum(['BOOKED', 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE',
  'ACCEPTED_BY_PROVIDER', 'REJECTED_NO_EFFECT', 'NOT_SENT', 'PENDING_VERIFICATION']);
const outcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('COMPLETED'), resultCode: z.enum(['BOOKED', 'ACCEPTED_BY_PROVIDER']) }).strict(),
  z.object({ status: z.literal('FAILED'), resultCode: resultCodeSchema.nullable() }).strict(),
  z.object({ status: z.literal('UNCERTAIN') }).strict(),
]);
const finalizeSchema = z.object({ operationId: tenantIdSchema, ownerToken: tenantIdSchema,
  ownerVersion: expectedVersionSchema, outcome: outcomeSchema }).strict();

export interface AuthorizeRequest {
  readonly operationId: string;
  readonly ownerToken: string;
  readonly ownerVersion: string;
  readonly configVersion?: string | undefined;
}

export interface FinalizeRequest {
  readonly operationId: string;
  readonly ownerToken: string;
  readonly ownerVersion: string;
  readonly outcome: OperationOutcomeInput;
}

export type SmsRetryRequest = z.infer<typeof smsRetrySchema>;

export interface OperationRepository {
  claim(trusted: TrustedOperationContext, claim: OperationClaim): Promise<ClaimResult>;
  authorize(trusted: TrustedOperationContext, request: AuthorizeRequest): Promise<AuthorizeResult>;
  authorizeSmsRetry(trusted: TrustedOperationContext, request: SmsRetryRequest): Promise<AuthorizeResult>;
  /** `permit` is pre-reserved before the tenant transaction, exactly like the
   * lifecycle adapter; an unused reservation is not refunded. */
  finalize(trusted: TrustedOperationContext, request: FinalizeRequest, permit: EncryptionPermit): Promise<FinalizeResult>;
  /**
   * Read-only replay lookup under the tenant lock. Never inserts an operation
   * intent; used to find an existing stable operation key before freshness
   * checks of a signed relay/slot proof (R-05 §10/§11).
   */
  lookup?(trusted: TrustedOperationContext, claim: OperationClaim): Promise<ReplayLookupResult | null>;
}

export type ReplayLookupResult =
  | Extract<ClaimResult, { status: 'OPERATION_REPLAY' }>
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' }
  | { readonly status: 'CALL_CONTEXT_EXPIRED' };

function parseContext(context: unknown): TrustedOperationContext {
  const parsed = contextSchema.safeParse(context);
  if (!parsed.success) throw new OperationError('OPERATION_INVALID');
  return parsed.data;
}

export class ClaimOperation {
  constructor(private readonly operations: OperationRepository) {}

  async execute(context: unknown, claim: unknown): Promise<ClaimResult> {
    const trusted = parseContext(context);
    const parsed = claimSchema.safeParse(claim);
    if (!parsed.success) throw new OperationError('OPERATION_INVALID');
    const value = parsed.data as OperationClaim;
    if (!validOperationClaim(value)) throw new OperationError('OPERATION_INVALID');
    return this.operations.claim(trusted, value);
  }

  /** Read-only replay lookup; no new operation intent is created. */
  async lookup(context: unknown, claim: unknown): Promise<ReplayLookupResult | null> {
    const trusted = parseContext(context);
    const parsed = claimSchema.safeParse(claim);
    if (!parsed.success) throw new OperationError('OPERATION_INVALID');
    const value = parsed.data as OperationClaim;
    if (!validOperationClaim(value)) throw new OperationError('OPERATION_INVALID');
    if (this.operations.lookup === undefined) return null;
    return this.operations.lookup(trusted, value);
  }
}

export class AuthorizeOperation {
  constructor(private readonly operations: OperationRepository) {}

  async execute(context: unknown, request: unknown): Promise<AuthorizeResult> {
    const trusted = parseContext(context);
    const parsed = authorizeSchema.safeParse(request);
    if (!parsed.success) throw new OperationError('OPERATION_INVALID');
    return this.operations.authorize(trusted, parsed.data);
  }

  async retrySms(context: unknown, request: unknown): Promise<AuthorizeResult> {
    const trusted = parseContext(context);
    const parsed = smsRetrySchema.safeParse(request);
    if (!parsed.success) throw new OperationError('OPERATION_INVALID');
    return this.operations.authorizeSmsRetry(trusted, parsed.data);
  }
}

export class FinalizeOperation {
  constructor(private readonly operations: OperationRepository) {}

  async execute(context: unknown, request: unknown, permit: EncryptionPermit): Promise<FinalizeResult> {
    const trusted = parseContext(context);
    const parsed = finalizeSchema.safeParse(request);
    if (!parsed.success) throw new OperationError('OPERATION_INVALID');
    const value = parsed.data as FinalizeRequest;
    // The kind is only known inside the repository; the caller still supplies a
    // closed outcome shape here so no arbitrary success code reaches SQL.
    if (!validOutcome('BOOKING', value.outcome) && !validOutcome('RELAY_SMS', value.outcome)
      && !validOutcome('BOOKING_SMS', value.outcome))
      throw new OperationError('OPERATION_INVALID');
    return this.operations.finalize(trusted, value, permit);
  }
}
