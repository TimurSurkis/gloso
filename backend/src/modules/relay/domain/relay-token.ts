/**
 * R-05 §11 `relay_token` — stateless HMAC reference (gloso:relay:v1).
 * Pure domain; no key material, no infra. Carries NO PII and no slot/service
 * payload: only version + tenant/call context + config_version + ONE relay
 * reason + issued_at/expires_at. Not a reservation; capability re-checked on
 * action. `kid` + `version` are inside the MAC; no client `alg`.
 */

export const RELAY_TOKEN_TTL_SECONDS = 300; // default 5 minutes
export const RELAY_TOKEN_VERSION = 1 as const;

/** Exactly the three dynamic reasons that REQUIRE a fresh token. */
export const RELAY_REASONS = ['CALENDAR_UNAVAILABLE', 'UNKNOWN_SERVICE', 'NO_SLOTS'] as const;
export type RelayReason = typeof RELAY_REASONS[number];
export function isRelayReason(value: unknown): value is RelayReason {
  return typeof value === 'string' && (RELAY_REASONS as readonly string[]).includes(value);
}

export interface RelayClaims {
  readonly tenantId: string;
  readonly callId: string;
  readonly configVersion: string;
  readonly reason: RelayReason;
}

export type RelayTokenVerification =
  | { readonly status: 'VALID'; readonly claims: RelayClaims }
  | { readonly status: 'EXPIRED'; readonly claims: RelayClaims }
  | { readonly status: 'INVALID' };

export class RelayTokenError extends Error {
  constructor(readonly code: 'INVALID_RELAY_CLAIMS' | 'DEPENDENCY_UNAVAILABLE') { super(code); this.name = 'RelayTokenError'; }
}

/** Pure infra-free codec contract. */
export interface RelayTokenCodec {
  /** `maxExpiresAt` clamps expiry (e.g. session expiry); default TTL 5 min. */
  issue(claims: RelayClaims, now: Date, maxExpiresAt?: Date): string;
  verify(token: string, now: Date): RelayTokenVerification;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^(0|[1-9][0-9]{0,18})$/;
const MAX_INT64 = 9_223_372_036_854_775_807n;

export function validRelayClaims(claims: RelayClaims): boolean {
  return UUID.test(claims.tenantId) && UUID.test(claims.callId)
    && VERSION.test(claims.configVersion) && BigInt(claims.configVersion) <= MAX_INT64
    && isRelayReason(claims.reason);
}
