import { z } from 'zod';
import { expectedVersionSchema, tenantIdSchema } from './validation.js';

const inputSchema = z.object({ tenantId: tenantIdSchema, expectedConfigVersion: expectedVersionSchema }).strict();
export type BeginOffboardingInput = z.infer<typeof inputSchema>;

export type OffboardingResult =
  | { tenant_id: string; code: 'OFFBOARDING'; offboarded_at: string; erase_after: string }
  | { tenant_id: string; code: 'ALREADY_ERASED' | 'TENANT_NOT_FOUND' | 'CONFIG_VERSION_CONFLICT' };

export interface OffboardingRepository {
  begin(input: BeginOffboardingInput): Promise<OffboardingResult>;
}

export class BeginOffboarding {
  constructor(private readonly repository: OffboardingRepository) {}

  execute(input: unknown): Promise<OffboardingResult> {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw new Error('OFFBOARDING_INPUT_INVALID');
    return this.repository.begin(parsed.data);
  }
}
