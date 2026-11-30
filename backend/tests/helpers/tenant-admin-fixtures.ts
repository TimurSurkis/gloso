import { randomUUID } from 'node:crypto';
import { CreateTenant } from '../../src/modules/tenants/application/create-tenant.js';
import type { ResourceAssignmentVerifier } from '../../src/modules/tenants/application/create-tenant.js';
import { ManagePilot } from '../../src/modules/access/application/manage-pilot.js';
import { WarsawPilotCalendar } from '../../src/infrastructure/warsaw-pilot.js';
import { PgTenantCreationRepository } from '../../src/infrastructure/database/tenant-creation-repository.js';
import { PgPilotAdministrationRepository } from '../../src/infrastructure/database/pilot-administration-repository.js';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { withTemporaryPostgres } from './temporary-postgres.js';
import type { TemporaryDatabase } from './temporary-postgres.js';
import { MutateTenant } from '../../src/modules/tenants/application/mutate-tenant.js';
import { PgTenantMutationRepository } from '../../src/infrastructure/database/tenant-mutation-repository.js';

export const testProfiles = { voice: ['local'], agent: ['local'], calendar: ['local'], sms: ['local'] };
export const partialTenant = { display_name: 'Fixture workshop', mode: 'RELAY' };
export const completeTenant = { ...partialTenant, voice_phone: '+15005550006', voice_profile_ref: 'local',
  agent_ref: 'fixture-agent', agent_profile_ref: 'local', employee_phone: '+15005550006', sms_profile_ref: 'local' };

async function tenantFixture(fixture: TemporaryDatabase) {
  const client = await fixture.connect(); await runMigrations(client);
  const pool = fixture.createPool(); const repository = new PgTenantCreationRepository(pool);
  const verifier: ResourceAssignmentVerifier = { verify: async (resource) => ({ status: 'VERIFIED_FOR_ASSIGNMENT', resource }) };
  const create = new CreateTenant(repository, verifier, testProfiles);
  const manage = new ManagePilot(new PgPilotAdministrationRepository(fixture.createPool(), new WarsawPilotCalendar()));
  const mutate = new MutateTenant(new PgTenantMutationRepository(fixture.createPool()), verifier, testProfiles);
  return { fixture, client, pool, repository, verifier, create, manage, mutate,
    async key(offsetSeconds = 0) {
      const seconds = (await client.query<{ seconds: string }>('SELECT floor(extract(epoch FROM clock_timestamp()))::text AS seconds')).rows[0]!.seconds;
      return `${BigInt(seconds) + BigInt(offsetSeconds)}:${randomUUID()}`;
    },
  };
}
export async function withTenantAdminFixture(run: (d: Awaited<ReturnType<typeof tenantFixture>>) => Promise<void>) {
  await withTemporaryPostgres(async (fixture) => { await run(await tenantFixture(fixture)); });
}
