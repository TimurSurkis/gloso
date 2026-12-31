export type BootstrapCode =
  | 'CONFIGURATION_INVALID'
  | 'PRODUCTION_NOT_SUPPORTED'
  | 'SERVER_STARTED'
  | 'SERVER_STOPPED'
  | 'STARTUP_FAILED'
  | 'DATABASE_PREPARED'
  | 'DATABASE_UNAVAILABLE'
  | 'KEY_CONFIGURATION_INVALID'
  | 'MAINTENANCE_FAILED'
  | 'ALERT_DISPATCH_FAILED'
  | 'CALL_RECONCILIATION_FAILED'
  | 'MEDIA_STREAMS_UNAVAILABLE'
  | 'SERVER_READY'
  | 'INTERNAL_ERROR';

const allowed = new Set<BootstrapCode>([
  'CONFIGURATION_INVALID', 'PRODUCTION_NOT_SUPPORTED', 'SERVER_STARTED',
  'SERVER_STOPPED', 'STARTUP_FAILED', 'INTERNAL_ERROR', 'DATABASE_PREPARED', 'DATABASE_UNAVAILABLE',
  'KEY_CONFIGURATION_INVALID', 'MAINTENANCE_FAILED', 'ALERT_DISPATCH_FAILED', 'CALL_RECONCILIATION_FAILED',
  'MEDIA_STREAMS_UNAVAILABLE', 'SERVER_READY',
]);

/** A closed event, not a generic logger accepting context, messages or errors. */
export function createSafeLog(write: (line: string) => void): (code: BootstrapCode) => void {
  return (code) => {
    write(JSON.stringify({ module: 'bootstrap', code: allowed.has(code) ? code : 'INTERNAL_ERROR' }));
  };
}
