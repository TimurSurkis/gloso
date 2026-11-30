import { Pool } from 'pg';
import { readLocalDatabaseConfig } from '../../src/infrastructure/database/local-config.js';
import { PgTenantCreationRepository } from '../../src/infrastructure/database/tenant-creation-repository.js';
import { PgPilotAdministrationRepository } from '../../src/infrastructure/database/pilot-administration-repository.js';
import { WarsawPilotCalendar } from '../../src/infrastructure/warsaw-pilot.js';
import { CreateTenant } from '../../src/modules/tenants/application/create-tenant.js';
import { ManagePilot } from '../../src/modules/access/application/manage-pilot.js';
import { MutateTenant } from '../../src/modules/tenants/application/mutate-tenant.js';
import { PgTenantMutationRepository } from '../../src/infrastructure/database/tenant-mutation-repository.js';
import { TenantAdminError } from '../../src/modules/tenants/domain/tenant.js';

let pool: Pool | undefined;
try {
  if (process.env.NODE_ENV !== 'test' || process.env.PROVIDER_MODE !== 'mock') throw new Error();
  const config = readLocalDatabaseConfig(process.env);
  if (config === undefined || !/^gloso_test_[a-f0-9]{32}$/.test(config.database ?? '')
    || typeof config.host !== 'string' || !config.host.includes('/gloso-tests-') || !config.host.endsWith('/socket')) throw new Error();
  for (const name of Object.keys(process.env)) if (name.startsWith('PG')) delete process.env[name];
  pool = new Pool({ ...config, max: 1, application_name: 'gloso_tenant_admin_worker' });
  const input = JSON.parse(process.env.TEST_TENANT_INPUT ?? '') as { command: string; key: string; body: unknown; tenantId: string };
  let result: unknown;
  if (input.command === 'CREATE') {
    const useCase = new CreateTenant(new PgTenantCreationRepository(pool), {
      verify: async (resource) => ({ status: 'VERIFIED_FOR_ASSIGNMENT', resource }),
    }, { voice: ['local'], agent: ['local'], calendar: ['local'], sms: ['local'] });
    result = await useCase.execute(input.key, input.body);
  } else if (input.command === 'ACTIVATE') {
    result = await new ManagePilot(new PgPilotAdministrationRepository(pool, new WarsawPilotCalendar())).activate(input.tenantId, input.body);
  } else if (input.command === 'PATCH') {
    result = await new MutateTenant(new PgTenantMutationRepository(pool), {
      verify: async (resource) => ({ status: 'VERIFIED_FOR_ASSIGNMENT', resource }),
    }, { voice: ['local'], agent: ['local'], calendar: ['local'], sms: ['local'] }).patch(input.tenantId, input.body);
  } else throw new Error();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error: unknown) {
  if (error instanceof TenantAdminError) process.stdout.write(`${JSON.stringify({ status: 'ERROR', code: error.code, config_version: error.configVersion })}\n`);
  else { process.stderr.write('TENANT_ADMIN_TEST_WORKER_FAILED\n'); process.exitCode = 1; }
} finally { await pool?.end(); }
