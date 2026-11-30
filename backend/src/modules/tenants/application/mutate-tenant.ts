import { changedAssignments } from '../domain/tenant.js';
import type { TenantSettings, TenantChanges, ResourceCandidate } from '../domain/tenant.js';
import { patchTenantParser, tenantIdSchema } from './validation.js';
import type { TenantProfileAllowlist } from './validation.js';
import { inputError } from './input-error.js';
import { verifyAssignments } from './create-tenant.js';
import type { ResourceAssignmentVerifier } from './create-tenant.js';
import type { TenantView } from './tenant-view.js';
import { replaceScheduleSchema, replaceServicesSchema } from './configuration-input.js';
import type { ScheduleReplacement, ServiceWrite } from './configuration-input.js';

export interface TenantMutationRepository {
  preflight(tenantId: string, expectedVersion: string): Promise<TenantSettings>;
  patch(tenantId: string, expectedVersion: string, changes: TenantChanges, verified: readonly ResourceCandidate[]): Promise<TenantView>;
  replaceServices(tenantId: string, expectedVersion: string, services: readonly ServiceWrite[]): Promise<TenantView>;
  replaceSchedule(tenantId: string, expectedVersion: string, settings: ScheduleReplacement): Promise<TenantView>;
}
const identity = (id: unknown): string => {
  const result = tenantIdSchema.safeParse(id); if (!result.success) throw inputError(result.error.issues, 'id'); return result.data;
};
export class MutateTenant {
  private readonly parsePatch: ReturnType<typeof patchTenantParser>;
  constructor(private readonly repository: TenantMutationRepository, private readonly verifier: ResourceAssignmentVerifier, allowlist: TenantProfileAllowlist) {
    this.parsePatch = patchTenantParser(allowlist);
  }
  async patch(id: unknown, body: unknown): Promise<TenantView> {
    const tenantId = identity(id); const { expectedVersion, changes } = this.parsePatch(body);
    const previous = await this.repository.preflight(tenantId, expectedVersion);
    const verified = await verifyAssignments(this.verifier, changedAssignments(previous, { ...previous, ...changes }));
    return this.repository.patch(tenantId, expectedVersion, changes, verified);
  }
  async replaceServices(id: unknown, body: unknown): Promise<TenantView> {
    const tenantId = identity(id); const result = replaceServicesSchema.safeParse(body);
    if (!result.success) throw inputError(result.error.issues);
    return this.repository.replaceServices(tenantId, result.data.expected_config_version, result.data.services);
  }
  async replaceSchedule(id: unknown, body: unknown): Promise<TenantView> {
    const tenantId = identity(id); const result = replaceScheduleSchema.safeParse(body);
    if (!result.success) throw inputError(result.error.issues);
    const { expected_config_version: version, ...settings } = result.data;
    return this.repository.replaceSchedule(tenantId, version, settings);
  }
}
