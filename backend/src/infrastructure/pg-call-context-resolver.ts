import { timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import type { CallContextResolution, CallContextResolver, TransportCredentials }
  from '../modules/calls/domain/call-context.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tokenPattern = /^[0-9a-f]{64}$/;

/**
 * A transport fact already proven by a verified provider adapter (V-02).
 * Carries ONLY the server-known call binding id — never caller PII and never
 * anything read from LLM JSON. `providerProfileRef` identifies the trusted
 * transport profile, not the caller.
 */
export interface VerifiedTransport {
  readonly callId: string;
  readonly providerProfileRef?: string;
}

/**
 * Injected verified-transport verifier. The real production implementation is
 * provider-specific (Twilio/ElevenLabs signature checks) and remains blocked
 * on V-02; this module never invents transport verification. Returns null for
 * any unauthenticated transport; throwing => fail-closed.
 */
export type TransportVerifier = (transport: TransportCredentials) => Promise<VerifiedTransport | null>;

interface SessionRow extends Record<string, unknown> {
  callId: string; tenantId: string; providerProfileRef: string;
  aiState: string; presence: string; handling: string; expiryText: string;
  lifecycle: string; eraseAfter: string | null; fresh?: boolean;
}

/**
 * Real, DB-backed `CallContextResolver` (not the local-mock test resolver).
 *
 * 1. An injected `TransportVerifier` proves the transport itself is authentic
 *    (V-02 adapter; NOT production-live here). Unknown/invalid => refusal.
 * 2. The trusted `callId` comes ONLY from that verified transport output,
 *    never from JSON. We re-read `call_sessions` server-side under DB time and
 *    require the session to exist, be unexpired, and bind tenant to a
 *    serviceable (`CONFIGURED`, or OFFBOARDING within erase window) tenant.
 *
 * Active/connected and handling checks for *new* operations are applied
 * downstream (`ClaimOperation`); replay-safe lookup stays available here.
 * Dependency/DB failure => `DEPENDENCY_UNAVAILABLE`, never a silent RESOLVED.
 */
export class PgCallContextResolver implements CallContextResolver {
  constructor(private readonly pool: Pool, private readonly verifyTransport: TransportVerifier) {}

  async resolve(transport: TransportCredentials): Promise<CallContextResolution> {
    let verified: VerifiedTransport | null;
    try { verified = await this.verifyTransport(transport); }
    catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }
    if (verified === null || !uuidPattern.test(verified.callId)) return { status: 'UNAUTHORIZED' };
    // Transport profile must match the provider profile bound to the session.
    if (verified.providerProfileRef !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/.test(verified.providerProfileRef))
      return { status: 'FORBIDDEN' };

    try {
      const result = await this.pool.query<SessionRow>(
        `SELECT s.call_id AS "callId",s.tenant_id AS "tenantId",s.provider_profile_ref AS "providerProfileRef",
           s.ai_state AS "aiState",s.ai_presence AS presence,s.handling_state AS handling,
           s.expires_at::text AS "expiryText",c.lifecycle,c.erase_after::text AS "eraseAfter",
           s.expires_at > clock_timestamp() AS fresh
         FROM public.call_sessions s JOIN public.tenant_config c ON c.tenant_id=s.tenant_id
         WHERE s.call_id=$1`, [verified.callId]);
      const row = result.rows[0];
      if (row === undefined) return { status: 'CALL_CONTEXT_EXPIRED' };
      if (verified.providerProfileRef !== undefined && verified.providerProfileRef !== row.providerProfileRef)
        return { status: 'FORBIDDEN' };
      // Server-side DB time is authoritative; an expired call context is not renewed.
      if ((row as SessionRow & { fresh?: boolean }).fresh !== true) return { status: 'CALL_CONTEXT_EXPIRED' };
      const serviceable = row.lifecycle === 'CONFIGURED'
        || (row.lifecycle === 'OFFBOARDING' && row.eraseAfter !== null && await this.eraseWindowOpen(row.eraseAfter));
      if (!serviceable) return { status: 'FORBIDDEN' };
      return { status: 'RESOLVED',
        context: { tenantId: row.tenantId, callId: row.callId, binding: row.providerProfileRef } };
    } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }
  }

  private async eraseWindowOpen(eraseAfter: string): Promise<boolean> {
    const result = await this.pool.query<{ ok: boolean }>(`SELECT $1::timestamptz > clock_timestamp() AS ok`, [eraseAfter]);
    return result.rows[0]?.ok === true;
  }
}

/**
 * Local-mock transport verifier for non-production composition/tests ONLY:
 * a separate `Authorization: Bearer <64-hex mock token>` + `X-Test-Call-Id`.
 * Callers must additionally refuse this in production (`assertLocalRuntime`);
 * it never reads call id from JSON. `testCallId` is the only id source.
 */
export function localMockTransportVerifier(mockToken: string): TransportVerifier {
  const expected = tokenPattern.test(mockToken) ? Buffer.from(mockToken, 'hex') : null;
  return async (transport: TransportCredentials): Promise<VerifiedTransport | null> => {
    if (expected === null) return null;
    const auth = transport.authorization;
    if (auth === null) return null;
    const match = /^Bearer ([0-9a-f]{64})$/.exec(auth);
    if (match === null) return null;
    const provided = Buffer.from(match[1]!, 'hex');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
    const callId = transport.testCallId;
    if (callId === null || !uuidPattern.test(callId)) return null;
    return { callId };
  };
}
