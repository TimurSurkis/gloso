/**
 * R-06 technical signal allowlist and delivery port (spec-audit-and-service-state
 * §6). The only payload a renderer may ever see is the four stored safe fields:
 * `tenant_id`, `category`, `code`, `requires_review`. There is no alert id,
 * provider/call/operation/audit id, name, contact, time, minute count, URL,
 * credential or free-form text here.
 */

export interface TechnicalAlertPayload {
  readonly tenantId: string;
  readonly category: string;
  readonly code: string;
  readonly requiresReview: boolean;
}

export type TechnicalAlertDelivery = 'ACCEPTED' | 'REJECTED' | 'UNKNOWN';

export interface TechnicalAlertPort {
  /** One physical send attempt; the adapter must not retry internally. */
  send(payload: TechnicalAlertPayload): Promise<TechnicalAlertDelivery>;
}

interface AllowlistEntry {
  readonly category: string;
  readonly codes: readonly string[];
  readonly requiresReview: boolean;
}

/** Mirrors the `technical_alerts.alert_allowlist` database CHECK. */
export const TECHNICAL_ALERT_ALLOWLIST: readonly AllowlistEntry[] = Object.freeze([
  Object.freeze({ category: 'PILOT_EXPIRED', codes: Object.freeze(['PILOT_ENDED']), requiresReview: false }),
  Object.freeze({ category: 'PILOT_MINUTES_EXHAUSTED', codes: Object.freeze(['MINUTES_EXHAUSTED']), requiresReview: false }),
  Object.freeze({ category: 'SMS_FAILURE', codes: Object.freeze(['SMS_REJECTED', 'SMS_OUTCOME_UNKNOWN', 'SMS_NOT_SENT']),
    requiresReview: true }),
  Object.freeze({ category: 'CALENDAR_RECOVERY_REQUIRED', codes: Object.freeze(['CALENDAR_OUTCOME_UNKNOWN']),
    requiresReview: true }),
  Object.freeze({ category: 'AI_RECOVERY_REQUIRED', codes: Object.freeze(['AI_END_UNCONFIRMED']), requiresReview: true }),
  Object.freeze({ category: 'USAGE_UNRESOLVED', codes: Object.freeze(['AI_DURATION_UNKNOWN', 'AI_FINAL_CONFLICT']),
    requiresReview: true }),
]);

export function isAllowedTechnicalAlert(payload: TechnicalAlertPayload): boolean {
  return payload.tenantId.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(payload.tenantId)
    && TECHNICAL_ALERT_ALLOWLIST.some((entry) => entry.category === payload.category
      && entry.codes.includes(payload.code) && entry.requiresReview === payload.requiresReview);
}
