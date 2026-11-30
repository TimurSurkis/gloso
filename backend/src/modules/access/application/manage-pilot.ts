import { z } from 'zod';
import { expectedVersionSchema, tenantIdSchema } from '../../tenants/application/validation.js';
import { inputError } from '../../tenants/application/input-error.js';

/** Synchronous local IANA arithmetic only. Never a provider/secret-store call. */
export interface PilotCalendar { endAfter14Days(activatedAt: Date): Date }
export interface PilotSnapshot {
  activatedAt: Date; endsAt: Date; minutesLimit: number; usedMinutes: string; usageUnresolved: boolean;
}
export interface PilotActivation {
  status: 'ACTIVATED' | 'ALREADY_ACTIVATED'; tenantId: string; configVersion: string; pilot: PilotSnapshot;
}
export interface AdmissionUpdate { tenantId: string; configVersion: string; paused: boolean }
export interface PilotAdministrationRepository {
  activate(tenantId: string, expectedVersion: string): Promise<PilotActivation>;
  setPaused(tenantId: string, expectedVersion: string, paused: boolean): Promise<AdmissionUpdate>;
}

const expected = z.object({ expected_config_version: expectedVersionSchema }).strict();
const pause = expected.extend({ paused: z.boolean() }).strict();
export class ManagePilot {
  constructor(private readonly repository: PilotAdministrationRepository) {}
  activate(id: unknown, body: unknown): Promise<PilotActivation> {
    const tenant = tenantIdSchema.safeParse(id); const input = expected.safeParse(body);
    if (!tenant.success) throw inputError(tenant.error.issues, 'id');
    if (!input.success) throw inputError(input.error.issues);
    return this.repository.activate(tenant.data, input.data.expected_config_version);
  }
  setPaused(id: unknown, body: unknown): Promise<AdmissionUpdate> {
    const tenant = tenantIdSchema.safeParse(id); const input = pause.safeParse(body);
    if (!tenant.success) throw inputError(tenant.error.issues, 'id');
    if (!input.success) throw inputError(input.error.issues);
    return this.repository.setPaused(tenant.data, input.data.expected_config_version, input.data.paused);
  }
}
