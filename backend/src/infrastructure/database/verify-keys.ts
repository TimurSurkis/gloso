import type { Client, QueryResult } from 'pg';
import { AuditError } from '../../modules/audit/domain/audit.js';
import type { EncryptedAudit } from '../../modules/audit/domain/audit.js';
import { AesGcmAuditCodec } from '../audit-codec.js';
import type { KeyringSnapshot } from '../keyring.js';

/** Run after expiry cleanup. Does not reserve quota, mutate rows or rewrap.
 * Authentication checks only unexpired explicit encrypted projections in
 * bounded pages. Decoded 6-byte projections never leave this function.
 */
export async function verifyKeyConfiguration(client: Client, keys: KeyringSnapshot): Promise<void> {
  try {
    const ids = keys.ids('audit');
    const budgets = await client.query<{ key_id: string; reserved: string }>(
      'SELECT key_id,reserved_encryptions::text AS reserved FROM public.audit_key_budgets WHERE key_id=ANY($1::text[])', [ids]);
    if (budgets.rows.length !== ids.length || !budgets.rows.some((row) => row.key_id === keys.writerId('audit') && BigInt(row.reserved) < 16_777_216n)) throw new Error();
    const missing = await client.query(`SELECT 1 FROM public.call_sessions WHERE expires_at>clock_timestamp()
      AND NOT (idempotency_key_id=ANY($1::text[])) LIMIT 1`, [keys.ids('idempotency')]);
    if (missing.rowCount !== 0) throw new Error();
    const codec = new AesGcmAuditCodec(keys);
    let after: string | null = null;
    for (;;) {
      const page: QueryResult<EncryptedAudit> = await client.query(`SELECT audit_id AS "auditId",tenant_id AS "tenantId",
        hour_start AS "hourStart",expires_at AS "expiresAt",format_version AS "formatVersion",key_id AS "keyId",
        revision,nonce,ciphertext,auth_tag AS "authTag" FROM public.audit_logs
        WHERE expires_at>clock_timestamp() AND ($1::uuid IS NULL OR audit_id>$1::uuid) ORDER BY audit_id LIMIT 100`, [after]);
      if (page.rows.length === 0) break;
      const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
      for (const row of page.rows) {
        if (row.expiresAt.getTime() <= now.getTime()) continue;
        // pg returns bigint as decimal text; never convert revision to Number.
        codec.decrypt({ ...row, revision: BigInt(row.revision) }, now);
      }
      after = page.rows.at(-1)!.auditId;
    }
  } catch { throw new AuditError('KEY_CONFIGURATION_INVALID'); }
}
