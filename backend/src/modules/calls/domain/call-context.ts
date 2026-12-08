/**
 * CallContextResolver (spec-backend-architecture §ports,
 * spec-local-core-contracts §3, R-05 §10/§12). Resolves verified transport
 * into a trusted server-side binding; NEVER trusts tenant_id/call_id/agent_id
 * from LLM JSON. Only authenticated transport input is accepted. Failure is a
 * safe refusal. No caller PII, no provider secrets in the returned context.
 */

export interface CallContext {
  readonly tenantId: string;
  readonly callId: string;
  /** Opaque session binding id (never a caller phone or provider secret). */
  readonly binding: string;
}

export interface TransportCredentials {
  /** Authenticated transport material (headers/token), already verified syntax. */
  readonly authorization: string | null;
  /** Opaque SIP transport proof; exclusively populated from the provider header. */
  readonly sipCorrelation?: string;
  /** Local-mock-only test header; production composition must reject it. */
  readonly testCallId: string | null;
}

export type CallContextResolution =
  | { readonly status: 'RESOLVED'; readonly context: CallContext }
  | { readonly status: 'UNAUTHORIZED' }
  | { readonly status: 'FORBIDDEN' }
  | { readonly status: 'CALL_CONTEXT_EXPIRED' }
  | { readonly status: 'DEPENDENCY_UNAVAILABLE' };

export interface CallContextResolver {
  resolve(transport: TransportCredentials): Promise<CallContextResolution>;
}
