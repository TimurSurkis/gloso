import { assertLocalRuntime } from '../config.js';
import type { RuntimeConfig } from '../config.js';
import type { LocalAdmissionContext, LocalAdmissionReadiness, LocalReadinessResult } from '../modules/access/application/tenant-status.js';

/**
 * Local composition has no VERIFIED provider readiness. A local mock dispatch
 * adapter now exists, but presence of a port is not provider readiness, mock
 * provider state is not real Google/Twilio verification, and nothing invents a
 * working integration. Local readiness for NEW AI admission therefore cannot
 * be established here; fail-closed, never `allowed=true`. Mock adapters stay
 * local-only and this cannot be enabled in production (`assertLocalRuntime`).
 */
export class NoDispatchAdapterLocalReadiness implements LocalAdmissionReadiness {
  constructor(config: RuntimeConfig) { assertLocalRuntime(config.environment, config.providerMode); }

  async checkAdmission(_context: LocalAdmissionContext): Promise<LocalReadinessResult> { return { status: 'UNAVAILABLE' }; }
}
