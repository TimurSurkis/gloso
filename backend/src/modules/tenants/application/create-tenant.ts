import { createHash } from 'node:crypto';
import { assignmentCandidates, TenantAdminError } from '../domain/tenant.js';
import type { ResourceCandidate, TenantSettings } from '../domain/tenant.js';
import { createTenantParser } from './validation.js';
import type { TenantProfileAllowlist } from './validation.js';
import { TenantInputError } from './input-error.js';

export interface TenantCreateKey { readonly digest: Uint8Array; readonly issuedSeconds: string }
export type TenantCreated = { status: 'CREATED' | 'CREATE_REPLAY'; tenantId: string };
export interface TenantCreationRepository {
  /** Live replay first; otherwise checks freshness by DB time, without tenant locks. */
  inspectKey(key: TenantCreateKey): Promise<TenantCreated | null>;
  create(key: TenantCreateKey, settings: TenantSettings): Promise<TenantCreated>;
}
export interface ResourceAssignmentVerifier {
  verify(candidate: ResourceCandidate): Promise<{ status: 'VERIFIED_FOR_ASSIGNMENT'; resource: ResourceCandidate }
    | { status: 'UNKNOWN' | 'UNAVAILABLE' }>;
}

export function tenantCreateKey(input: unknown): TenantCreateKey {
  if (input === undefined) throw new TenantAdminError('IDEMPOTENCY_KEY_REQUIRED');
  if (typeof input !== 'string' || input.length > 64 || !/^(0|[1-9][0-9]*):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input)) {
    throw new TenantInputError([{ field: 'headers', code: 'INVALID_FORMAT' }]);
  }
  return { digest: createHash('sha256').update(`admin:create-tenant:v1:${input}`, 'utf8').digest(), issuedSeconds: input.split(':')[0]! };
}

export async function verifyAssignments(verifier: ResourceAssignmentVerifier, candidates: readonly ResourceCandidate[]): Promise<ResourceCandidate[]> {
  const verified: ResourceCandidate[] = [];
  for (const candidate of candidates) {
    try {
      const result = await verifier.verify({ ...candidate });
      if (result.status === 'UNAVAILABLE') throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
      if (result.status !== 'VERIFIED_FOR_ASSIGNMENT' || result.resource.kind !== candidate.kind
        || result.resource.id !== candidate.id || result.resource.profile !== candidate.profile) throw new TenantAdminError('RESOURCE_NOT_VERIFIED');
      verified.push({ ...candidate });
    } catch (error: unknown) {
      if (error instanceof TenantAdminError) throw error;
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }
  return verified;
}

/** Internal trusted-Admin use case, not an authenticated HTTP endpoint. No body
 * cache/hash/pending draft survives a request. Verification runs before SQL locks.
 */
export class CreateTenant {
  private readonly parse: (value: unknown) => TenantSettings;
  constructor(private readonly repository: TenantCreationRepository, private readonly verifier: ResourceAssignmentVerifier,
    allowlist: TenantProfileAllowlist) { this.parse = createTenantParser(allowlist); }

  async execute(header: unknown, body: unknown): Promise<TenantCreated> {
    const settings = this.parse(body); const key = tenantCreateKey(header);
    const replay = await this.repository.inspectKey(key);
    if (replay !== null) return replay;
    await verifyAssignments(this.verifier, assignmentCandidates(settings));
    return this.repository.create(key, settings);
  }
}
