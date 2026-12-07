import { Client } from 'pg';
import { readBackendDatabaseConfig } from '../infrastructure/database/local-config.js';
import { registerAuditKey } from '../infrastructure/database/audit-budget.js';
import { verifyDatabaseSchema } from '../infrastructure/database/verify-schema.js';
import { readLocalKeyring } from '../infrastructure/keyring.js';

let client: Client | undefined;
let failed = false;
const fail = () => {
  if (failed) return;
  failed = true; process.exitCode = 1;
  process.stderr.write('{"module":"audit","code":"AUDIT_KEY_REGISTRATION_FAILED"}\n');
};
try {
  const config = readBackendDatabaseConfig(process.env);
  const keys = readLocalKeyring(process.env, [process.env.ADMIN_API_TOKEN, process.env.ADMIN_API_PREVIOUS_TOKEN].filter((value): value is string => value !== undefined));
  const args = process.argv.slice(2);
  const keyId = args[1];
  if (config === undefined || keys === undefined || args.length !== 2 || args[0] !== '--key-id'
    || keyId === undefined || !keys.has('audit', keyId)) throw new Error();
  for (const name of Object.keys(process.env)) if (name.startsWith('PG')) delete process.env[name];
  client = new Client(config);
  client.on('error', fail);
  await client.connect();
  await verifyDatabaseSchema(client);
  await registerAuditKey(client, keyId);
} catch { fail(); }
finally { try { await client?.end(); } catch { fail(); } }
if (!failed) process.stderr.write('{"module":"audit","code":"AUDIT_KEY_REGISTERED"}\n');
