/** Stateless HMAC-signed slot link (spec-scheduling-and-booking §5). The token
 * carries only tenant/call/service ids, config version and visit instants; no
 * phone, name or other PII. Base64url is encoding, not encryption; neither the
 * token nor visit times may be stored or logged. TTL is an engineering test
 * value, not an agreed product rule.
 */
export const SLOT_TOKEN_TTL_SECONDS = 900;

export interface SlotClaims {
  readonly tenantId: string;
  readonly callId: string;
  readonly serviceId: string;
  readonly startAt: Date;
  readonly endAt: Date;
  /** Server bigint as a decimal string; checked again before dispatch. */
  readonly configVersion: string;
}

export interface SlotExpectation {
  readonly tenantId: string;
  readonly callId: string;
  readonly serviceId: string;
  readonly startAt: Date;
  readonly endAt: Date;
  readonly configVersion: string;
}

export type SlotTokenVerification =
  | { readonly status: 'VALID'; readonly claims: SlotClaims }
  /** Signature/context intact but expired: only a safe lookup of an existing
   * technical result is allowed; a new operation must not start. */
  | { readonly status: 'EXPIRED'; readonly claims: SlotClaims }
  | { readonly status: 'INVALID' };

export interface SlotTokenCodec {
  /** `maxExpiresAt` clamps expiry (call expiry); default TTL 15 minutes. */
  issue(claims: SlotClaims, now: Date, maxExpiresAt?: Date): string;
  verify(token: string, now: Date): SlotTokenVerification;
}

export class SlotTokenError extends Error {
  constructor(readonly code: 'INVALID_SLOT_CLAIMS' | 'DEPENDENCY_UNAVAILABLE') {
    super(code); this.name = 'SlotTokenError';
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const versionPattern = /^(0|[1-9][0-9]{0,18})$/;
const maxVersion = 9_223_372_036_854_775_807n;

export function validSlotClaims(claims: SlotClaims): boolean {
  return uuidPattern.test(claims.tenantId) && uuidPattern.test(claims.callId) && uuidPattern.test(claims.serviceId)
    && versionPattern.test(claims.configVersion) && BigInt(claims.configVersion) <= maxVersion
    && Number.isFinite(claims.startAt.getTime()) && Number.isFinite(claims.endAt.getTime())
    && claims.startAt.getTime() % 1000 === 0 && claims.endAt.getTime() % 1000 === 0
    && claims.startAt.getTime() < claims.endAt.getTime();
}

/** Exact context comparison used before dispatch; config version is included. */
export function slotClaimsMatch(claims: SlotClaims, expected: SlotExpectation): boolean {
  return claims.tenantId === expected.tenantId && claims.callId === expected.callId
    && claims.serviceId === expected.serviceId && claims.configVersion === expected.configVersion
    && claims.startAt.getTime() === expected.startAt.getTime() && claims.endAt.getTime() === expected.endAt.getTime();
}
