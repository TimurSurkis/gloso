import { z } from 'zod';
import { ConfigurationError, assertLocalRuntime } from '../config.js';
import type { RuntimeConfig } from '../config.js';
import type { ResourceAssignmentVerifier } from '../modules/tenants/application/create-tenant.js';
import type { ResourceCandidate } from '../modules/tenants/domain/tenant.js';

const profile = z.string().regex(/^mock(?:_[a-z0-9_-]{1,48})?$/);
const profiles = z.array(profile).max(8).refine((values) => new Set(values).size === values.length);
const resource = z.object({ kind: z.enum(['VOICE', 'AGENT', 'CALENDAR']), id: z.string().max(200), profile,
  result: z.enum(['VERIFIED_FOR_ASSIGNMENT', 'UNKNOWN', 'UNAVAILABLE']) }).strict().refine((value) =>
  value.kind === 'VOICE' ? value.id === '+15005550006' : value.kind === 'AGENT' ? /^mock-agent-[a-z0-9_-]{1,64}$/.test(value.id)
    : /^mock-calendar-[a-z0-9_-]{1,64}@example\.invalid$/.test(value.id));
const fixturesSchema = z.object({ profiles: z.object({ voice: profiles, agent: profiles, calendar: profiles, sms: profiles }).strict(),
  resources: z.array(resource).max(64) }).strict().refine((value) => {
  const keys = new Set<string>();
  return value.resources.every((r) => {
    const key = `${r.kind}:${r.id}`;
    if (keys.has(key) || !value.profiles[r.kind === 'VOICE' ? 'voice' : r.kind === 'AGENT' ? 'agent' : 'calendar'].includes(r.profile)) return false;
    keys.add(key); return true;
  });
});
export type LocalAdminFixtures = z.infer<typeof fixturesSchema>;

export function readLocalAdminFixtures(env: NodeJS.ProcessEnv, config: RuntimeConfig, dependenciesReadyToConfigure: boolean): LocalAdminFixtures | undefined {
  assertLocalRuntime(config.environment, config.providerMode);
  if (env.LOCAL_ADMIN_API === undefined && env.LOCAL_ADMIN_FIXTURES_JSON === undefined) return undefined;
  if (config.providerMode !== 'mock' || env.LOCAL_ADMIN_API !== 'enabled' || !dependenciesReadyToConfigure)
    throw new ConfigurationError('CONFIGURATION_INVALID');
  try {
    const raw = env.LOCAL_ADMIN_FIXTURES_JSON;
    if (raw !== undefined && Buffer.byteLength(raw) > 16 * 1024) throw new Error();
    return fixturesSchema.parse(raw === undefined ? { profiles: { voice: [], agent: [], calendar: [], sms: [] }, resources: [] } : JSON.parse(raw));
  } catch { throw new ConfigurationError('CONFIGURATION_INVALID'); }
}

/** Static, synthetic LOCAL fixture only: it verifies fixture assignments, not a
 * live provider. This is NOT a real assignment/reuse proof and does not make a
 * mock control plane a production provider.
 */
export class LocalFixtureAssignmentVerifier implements ResourceAssignmentVerifier {
  private readonly resources: ReadonlyMap<string, LocalAdminFixtures['resources'][number]>;
  constructor(config: RuntimeConfig, fixtures: LocalAdminFixtures) {
    assertLocalRuntime(config.environment, config.providerMode);
    if (config.providerMode !== 'mock') throw new ConfigurationError('CONFIGURATION_INVALID');
    this.resources = new Map(fixtures.resources.map((value) => [`${value.kind}:${value.id}`, { ...value }]));
  }
  async verify(candidate: ResourceCandidate): ReturnType<ResourceAssignmentVerifier['verify']> {
    const fixture = this.resources.get(`${candidate.kind}:${candidate.id}`);
    if (fixture === undefined || fixture.profile !== candidate.profile) return { status: 'UNKNOWN' };
    return fixture.result === 'VERIFIED_FOR_ASSIGNMENT' ? { status: 'VERIFIED_FOR_ASSIGNMENT', resource: { ...candidate } }
      : { status: fixture.result };
  }
}
