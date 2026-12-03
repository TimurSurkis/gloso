import { parseArgs } from 'node:util';
import { Client, Pool } from 'pg';
import { AesGcmAuditCodec } from '../infrastructure/audit-codec.js';
import { AuditBudgetStore } from '../infrastructure/database/audit-budget.js';
import { PgCallOperationRepository } from '../infrastructure/database/call-operation-repository.js';
import { readLocalDatabaseConfig } from '../infrastructure/database/local-config.js';
import { PgTenantOffboardingRepository } from '../infrastructure/database/tenant-offboarding-repository.js';
import { verifyDatabaseSchema } from '../infrastructure/database/verify-schema.js';
import { readLocalKeyring } from '../infrastructure/keyring.js';
import { BeginOffboarding } from '../modules/tenants/application/begin-offboarding.js';
import type { OffboardingResult } from '../modules/tenants/application/begin-offboarding.js';

let client: Client | undefined;
let pool: Pool | undefined;
let result: OffboardingResult | undefined;
let failed = false;
const fail = () => {
  if (failed) return;
  failed = true;
  process.exitCode = 1;
  process.stderr.write('{"module":"tenants","code":"OFFBOARDING_FAILED"}\n');
};

try {
  const { values, tokens } = parseArgs({ options: {
    'tenant-id': { type: 'string' },
    'expected-config-version': { type: 'string' },
  }, tokens: true });
  if (tokens.length !== 2) throw new Error();
  const config = readLocalDatabaseConfig(process.env);
  const adminSecrets = [process.env.ADMIN_API_TOKEN, process.env.ADMIN_API_PREVIOUS_TOKEN]
    .filter((value) => value !== undefined);
  const keys = readLocalKeyring(process.env, adminSecrets);
  if (config === undefined || keys === undefined) throw new Error();
  for (const name of Object.keys(process.env)) if (name.startsWith('PG')) delete process.env[name];
  client = new Client(config);
  client.on('error', fail);
  await client.connect();
  await verifyDatabaseSchema(client);

  pool = new Pool(config);
  pool.on('error', fail);
  const budget = new AuditBudgetStore(pool);
  const operations = new PgCallOperationRepository(pool, keys, new AesGcmAuditCodec(keys));
  const offboarding = new BeginOffboarding(new PgTenantOffboardingRepository(pool, operations,
    (count) => budget.reserve(keys.writerId('audit'), count)));
  result = await offboarding.execute({ tenantId: values['tenant-id'], expectedConfigVersion: values['expected-config-version'] });
} catch { fail(); }
finally {
  try { await pool?.end(); } catch { fail(); }
  try { await client?.end(); } catch { fail(); }
}
if (!failed && result !== undefined) {
  if (result.code !== 'OFFBOARDING' && result.code !== 'ALREADY_ERASED') process.exitCode = 1;
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
