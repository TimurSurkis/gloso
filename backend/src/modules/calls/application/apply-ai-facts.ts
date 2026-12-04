import { z } from 'zod';
import { aiMinutes } from '../../access/domain/ai-minutes.js';
import type { EncryptionPermit } from '../../audit/application/ports.js';
import { CallLifecycleError } from '../domain/lifecycle.js';
import type { AiFact, CallLifecycleBinding } from '../domain/lifecycle.js';

export interface TrustedCallIdentity { readonly tenantId: string; readonly callId: string }
export type CallFactResult = { status: 'APPLIED' | 'REPLAY' | 'FINAL_CONFLICT' | 'CALL_UNAVAILABLE' | 'REJECTED' };
export interface CallFactsRepository {
  apply(identity: TrustedCallIdentity, fact: AiFact, permit: EncryptionPermit,
    expectedBinding?: CallLifecycleBinding): Promise<CallFactResult>;
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const identitySchema = z.object({ tenantId: uuid, callId: uuid }).strict();
const date = z.date();
const factSchema = z.union([
  z.object({ type: z.literal('CONNECTED'), startedAt: date }).strict(),
  z.object({ type: z.literal('END_UNCONFIRMED') }).strict(),
  z.object({ type: z.literal('ENDED'), presence: z.literal('CONNECTED'), startedAt: date,
    endedAt: date.nullable(), aiSeconds: z.number().finite().nonnegative().nullable() }).strict(),
  z.object({ type: z.literal('ENDED'), presence: z.enum(['UNKNOWN', 'NOT_CONNECTED']), endedAt: date.nullable() }).strict(),
]);

/** Identity and evidence must come from a verified resolver or AI-segment
 * adapter. Structural validation does not establish that trust. */
export class ApplyAiFacts {
  constructor(private readonly repository: CallFactsRepository) {}
  async execute(identity: TrustedCallIdentity, evidence: unknown, permit: EncryptionPermit,
    expectedBinding?: CallLifecycleBinding): Promise<CallFactResult> {
    let fact: AiFact;
    let context: TrustedCallIdentity;
    try {
      context = identitySchema.parse(identity);
      const value = factSchema.parse(evidence);
      fact = value.type === 'CONNECTED' ? { type: 'CONNECTED', startedAt: new Date(value.startedAt) }
        : value.type === 'END_UNCONFIRMED' ? { type: 'END_UNCONFIRMED' } : { type: 'ENDED', presence: value.presence,
        startedAt: value.presence === 'CONNECTED' ? new Date(value.startedAt) : null,
        endedAt: value.endedAt === null ? null : new Date(value.endedAt),
        minutes: value.presence === 'NOT_CONNECTED' ? 0
          : value.presence === 'CONNECTED' && value.aiSeconds !== null ? aiMinutes(value.aiSeconds) : null };
    } catch { throw new CallLifecycleError('CALL_FACTS_INVALID'); }
    return this.repository.apply(context, fact, permit, expectedBinding);
  }
}
