import { Pool } from 'pg';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { readLocalKeyring } from '../../src/infrastructure/keyring.js';
import { readLocalDatabaseConfig } from '../../src/infrastructure/database/local-config.js';
import { AuditBudgetStore } from '../../src/infrastructure/database/audit-budget.js';
import { PgCallLifecycleRepository } from '../../src/infrastructure/database/call-lifecycle-repository.js';
import { ApplyAiFacts } from '../../src/modules/calls/application/apply-ai-facts.js';

// Standalone test process only; never compiled into dist or registered as an
// HTTP/mock production transport. Target always belongs to its parent fixture.
let pool: Pool | undefined;
let budgetPool: Pool | undefined;
try {
  if (process.env.NODE_ENV !== 'test' || process.env.PROVIDER_MODE !== 'mock') throw new Error();
  const config = readLocalDatabaseConfig(process.env);
  const keys = readLocalKeyring(process.env, []);
  if (config === undefined || keys === undefined || !/^gloso_test_[a-f0-9]{32}$/.test(config.database ?? '')
    || typeof config.host !== 'string' || !config.host.includes('/gloso-tests-') || !config.host.endsWith('/socket')) throw new Error();
  for (const name of Object.keys(process.env)) if (name.startsWith('PG')) delete process.env[name];
  pool = new Pool({ ...config, max: 1, application_name: 'gloso_lifecycle_worker' });
  budgetPool = new Pool({ ...config, max: 1, application_name: 'gloso_lifecycle_budget' });
  const permit = await new AuditBudgetStore(budgetPool).reserve(keys.writerId('audit'), 3);
  const input = JSON.parse(process.env.TEST_LIFECYCLE_INPUT ?? '') as { tenantId: string; callId: string; startedAt: string; endedAt: string; aiSeconds: number };
  const useCase = new ApplyAiFacts(new PgCallLifecycleRepository(pool, new AesGcmAuditCodec(keys)));
  const result = await useCase.execute({ tenantId: input.tenantId, callId: input.callId }, { type: 'ENDED', presence: 'CONNECTED',
    startedAt: new Date(input.startedAt), endedAt: new Date(input.endedAt), aiSeconds: input.aiSeconds }, permit);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch {
  process.stderr.write('LIFECYCLE_TEST_WORKER_FAILED\n'); process.exitCode = 1;
} finally {
  await Promise.allSettled([pool?.end(), budgetPool?.end()]);
}
