import type { AuditOutcome } from './audit.js';

export interface OperationOutcome {
  readonly kind: 'BOOKING' | 'RELAY_SMS' | 'BOOKING_SMS';
  readonly status: 'PENDING' | 'UNCERTAIN' | 'COMPLETED' | 'FAILED';
}

export function auditOutcome(operations: readonly OperationOutcome[]): AuditOutcome | null {
  if (operations.some((o) => o.kind === 'BOOKING' && o.status === 'COMPLETED')) return 'BOOKING_CREATED';
  if (operations.some((o) => o.kind === 'RELAY_SMS' && o.status === 'COMPLETED')) return 'RELAY_SENT';
  const primary = operations.filter((o) => o.kind !== 'BOOKING_SMS');
  if (primary.some((o) => o.status === 'PENDING' || o.status === 'UNCERTAIN')) return null;
  return primary.some((o) => o.status === 'FAILED') ? 'ERROR' : null;
}
