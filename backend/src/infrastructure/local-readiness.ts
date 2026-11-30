import { assertLocalRuntime } from '../config.js';
import type { RuntimeConfig } from '../config.js';
import type { LocalAdmissionContext, LocalAdmissionReadiness, LocalReadinessResult } from '../modules/access/application/tenant-status.js';

/**
 * Current local composition has NO dispatch-capable Calendar/SMS/telephony
 * adapter (spec-local-admin-testing / spec-local-core-contracts §3, §7):
 * presence of a port is not adapter existence, synthetic fixtures are not
 * provider readiness, and nothing invents a working integration. Local
 * readiness for NEW AI admission therefore cannot be established here;
 * fail-closed, never `allowed=true`. Mock adapters stay local-only and this
 * cannot be enabled in production (`assertLocalRuntime`).
 */
export class NoDispatchAdapterLocalReadiness implements LocalAdmissionReadiness {
  constructor(config: RuntimeConfig) { assertLocalRuntime(config.environment, config.providerMode); }

  async checkAdmission(_context: LocalAdmissionContext): Promise<LocalReadinessResult> { return { status: 'UNAVAILABLE' }; }
}
